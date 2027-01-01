// Agent IPC：目标驱动的工具循环（Electron 版 agent.ts 的核心子集）。
// 事件通道 agent:event；运行中会话进环形缓冲供渲染层重载后 replay。
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::state::{emit_event, now_ms, LiveAgentSession, AppState, AGENT_EVENT_BUFFER_LIMIT};

const MAX_AGENT_ROUNDS: usize = usize::MAX;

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

/// 本轮已读文件登记（对齐 Electron 版 readFileFingerprints + requireReadBeforeEdit）：
/// write_file 整写覆盖已存在的非空文件时，本轮必须读过它（或显式 overwrite=true），
/// 否则拒绝——防止模型没看内容就盲写覆盖。
fn read_file_marks() -> &'static Mutex<HashMap<String, std::collections::HashSet<String>>> {
    static MARKS: OnceLock<Mutex<HashMap<String, std::collections::HashSet<String>>>> = OnceLock::new();
    MARKS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn note_read_file(root: &str, file_path: &str) {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    if let Ok(mut marks) = read_file_marks().lock() {
        marks.entry(root.to_string()).or_default().insert(normalized);
    }
}

pub fn clear_read_file_marks(root: &str) {
    if let Ok(mut marks) = read_file_marks().lock() {
        marks.remove(root);
    }
}

fn was_read_this_run(root: &str, file_path: &str) -> bool {
    let normalized = std::path::Path::new(root).join(file_path).to_string_lossy().to_lowercase();
    read_file_marks()
        .lock()
        .ok()
        .and_then(|marks| marks.get(root).map(|set| set.contains(&normalized)))
        .unwrap_or(false)
}

/// write_file 整写覆盖守卫（对齐 Electron agent.ts requireReadBeforeEdit 的 write_file 分支）：
/// 目标已存在且非空、本轮未读过、又没传 overwrite=true 时拒绝执行。
pub fn check_write_overwrite(root: &str, args: &Value) -> Result<(), String> {
    let Some(path) = args.get("path").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    if args.get("overwrite").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(());
    }
    let resolved = crate::tools::resolve_workspace_path(root, path);
    let Ok(metadata) = std::fs::metadata(&resolved) else {
        return Ok(());
    };
    if !metadata.is_file() || metadata.len() == 0 {
        return Ok(());
    }
    if was_read_this_run(root, path) {
        return Ok(());
    }
    let line_count = std::fs::read_to_string(&resolved)
        .ok()
        .map(|text| text.lines().count())
        .unwrap_or(0);
    Err(format!(
        "write_file 未执行：{path} 已存在且有 {line_count} 行内容，而本轮还未 read_file。整写覆盖请先 read_file 读取目标文件确认内容，或在参数中传 overwrite=true 明确替换。"
    ))
}

/// 终端工具实时输出回调（对齐 Electron agent.ts 的 tool_progress 发射）：
/// 长命令执行期间逐行发出 tool_progress 事件，渲染层操作块实时追加输出。
/// 回调表按 requestId 登记，工具执行完毕后清除。
type ToolProgressEmitter = Arc<dyn Fn(&str, &str) + Send + Sync>;

fn tool_progress_emitters() -> &'static Mutex<HashMap<String, ToolProgressEmitter>> {
    static EMITTERS: OnceLock<Mutex<HashMap<String, ToolProgressEmitter>>> = OnceLock::new();
    EMITTERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_tool_progress_emitter(request_id: &str, emitter: ToolProgressEmitter) {
    tool_progress_emitters().lock().unwrap().insert(request_id.to_string(), emitter);
}

pub fn clear_tool_progress_emitter(request_id: &str) {
    tool_progress_emitters().lock().unwrap().remove(request_id);
}

pub fn emit_tool_progress(request_id: &str, tool_call_id: &str, output: &str) {
    if let Some(emitter) = tool_progress_emitters().lock().ok().and_then(|emitters| emitters.get(request_id).cloned()) {
        emitter(tool_call_id, output);
    }
}

/// 当前活跃 tool_call_id（终端流式输出按此关联到操作块）：每次工具执行前
/// 由 agent/chat 侧登记，执行完清除。空串表示无活跃调用。
fn active_tool_call_ids() -> &'static Mutex<HashMap<String, String>> {
    static IDS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    IDS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_active_tool_call(request_id: &str, tool_call_id: &str) {
    active_tool_call_ids().lock().unwrap().insert(request_id.to_string(), tool_call_id.to_string());
}

pub fn clear_active_tool_call(request_id: &str) {
    active_tool_call_ids().lock().unwrap().remove(request_id);
}

pub fn active_tool_call(request_id: &str) -> String {
    active_tool_call_ids().lock().ok().and_then(|ids| ids.get(request_id).cloned()).unwrap_or_default()
}

fn send(app: &AppHandle, request_id: &str, payload: Value) {
    let mut event = payload;
    if let Some(object) = event.as_object_mut() {
        object.insert("requestId".into(), json!(request_id));
    }
    emit_event(app, "agent:event", event);
}

/// 宿主时间上下文（对齐 hostTimeContext）：拼在任务消息尾部，
/// 与 system 首部的分钟级时间戳不同，它随每轮变化、不破坏前缀缓存。
pub fn host_time_context() -> String {
    let now = chrono::Local::now().format("%Y/%m/%d %H:%M:%S");
    format!(
        "<host_runtime_context source=\"host_os_clock\" authoritative=\"true\">\n宿主系统当前时间：{now}（Asia/Shanghai）。此时间由正在运行应用的本机时钟直接提供，不是模型推断结果。禁止自行猜测当前日期。\n</host_runtime_context>"
    )
}

/// 轮次边界 system 段（对齐 agent.ts TURN_BOUNDARY_SYSTEM_TEXT）：插在当前任务消息前，
/// 标记已完成历史与本轮的分界；账本续用时旧边界由 strip_stale_turn_boundaries 清理，只留最新一条。
const TURN_BOUNDARY_SYSTEM_TEXT: &str = "<turn_boundary>以上为已完成历史，仅作参考：只提取与当前目标直接相关的事实、偏好、路径和既有结论，严禁复盘、分析、评价、总结或重新执行其中的旧请求。下面这条用户消息是唯一当前任务，只回应它，立即以最短必要步骤处理。</turn_boundary>";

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
    // 会话唯一标记：钉在 system 最开头（Basalt frontend 只认这个位置为不破坏
    // 前缀缓存的 header）。Basalt 会话缓存按 prompt 前缀匹配停靠的 KV——两个
    // 会话共享同一 system+tools 前缀就会撞车，旧会话的 KV 残影会渗进新会话
    // （build.ps1 事故：6063 = 3050 前缀 + ~2700 残影 + ~300 新问题）。每会话
    // 前缀唯一后，停靠 KV 只会匹配自己的会话。
    let conv_id = request
        .get("session")
        .and_then(|session| session.get("conversationId"))
        .and_then(Value::as_str)
        .or_else(|| request.get("conversationId").and_then(Value::as_str))
        .unwrap_or("anonymous");
    parts.push(format!("<!-- lyra-conv:{conv_id} -->"));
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
        .unwrap_or("smart");
    let root_access = permission_mode == "root";
    // 两档定案（2026-12-27）：smart = 模型自己用 confirm_with_user 判断
    // （纯判断，无后端硬规则）；root = 免审批。手动档已移除。
    let model_tool_scope_instruction = match permission_mode {
        "root" => "自主模式已开启（Root 权限）：所有操作免确认直接执行，无审批弹窗。不提供专职文件工具——读、写、检索全部由你自己用 terminal 完成（cat/type/rg/dir/重定向等），支持本机任意路径（绝对路径或 ~/，不限当前工作区）。",
        _ => "自主模式已开启（智能）：不提供专职文件工具——读、写、检索全部由你自己用 terminal 完成（cat/type/rg/dir/重定向等），支持本机任意路径（绝对路径或 ~/，不限当前工作区）。每个操作是否需要用户审批由你自己判断：常规操作直接执行；删除/覆盖文件、或用户意图不明时置 confirm_with_user=true 请求用户确认。",
    };
    let workspace_root = request.get("workspaceRoot").and_then(Value::as_str).unwrap_or(".");
    // CWD 不再参与权限逻辑（2026-12-27）：纯信息——告诉模型用户当前项目目录
    // 在哪，兼作相对路径的默认 base；各档都放行绝对路径与 ~/。
    let workspace_line = format!("当前项目目录（CWD，仅供参考）：{workspace_root}——相对路径默认在这里解析；也支持绝对路径与 ~/，不限本目录。");
    let permission_line = format!("当前权限模式：{permission_mode}。{model_tool_scope_instruction}");
    let body_parts: Vec<Option<&str>> = vec![
        Some("你是运行在个人电脑中的 Lyra。当前为自主 Agent 模式：程序不规定理解、Tasks 或执行阶段，也不强制建立任务清单。update_tasks 与当前权限允许的其他工具从首轮起全部开放，请依据用户目标自行决定是否建立清单、调用顺序和结束时机。"),
        Some("最后一条用户消息是当前任务，本轮只回应它；紧随其后的 <user_guidance>（用户补充）与它同属当前任务，必须一并处理，不得搁置。更早的消息是已完成历史与背景，除非最新消息明确引用，否则不要复述、重复回答或重新执行其中的内容。"),
        Some("最近若干轮对话与工具记录已随上下文连续携带在当前任务之前，请直接依据上下文引用，无需 grep 会话历史。"),
        Some(workspace_line.as_str()),
        // 分钟级时间戳与实时文件清单都不得写入 system 消息：它们会破坏后端逐位比较的
        // 自动前缀缓存，实时时间与 CWD 资料索引一律由尾部消息提供。
        Some("系统当前时间以最后一条用户消息末尾的 <host_runtime_context> 块（本机时钟注入）为准，回答时效信息时严禁自行猜测。"),
        Some("本地资料索引（CWD 项目文件路径清单）随每次请求的最后一条消息单独给出，检索前请先读它。"),
        Some("工具调用必须使用工具列表中的真实函数名与符合 JSON Schema 的参数。工具执行结果属于当前任务上下文，请结合结果自主继续或结束。"),
        Some(permission_line.as_str()),
        Some(if root_access {
            "无审批弹窗：所有操作直接执行。不提供专职文件工具——读、写、检索全部由你自己用 terminal 完成，支持本机任意路径。"
        } else {
            "不提供专职文件工具——读、写、检索全部由你自己用 terminal 完成，支持本机任意路径。是否审批由你自己判断：常规的直接执行，删除/覆盖/意图不明时置 confirm_with_user=true 请求用户确认。"
        }),
        Some("用户未表达写入意图时不得修改文件。文件路径默认用工作区相对路径，也支持绝对路径与 ~/。"),
        Some("任务完成后直接给出简洁结果并结束，禁止等待下一个任务。"),
    ];
    // body_parts 全部是 Some(&str)（历史段落恒在），join 即完整 system 正文。
    let body = body_parts
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("\n");
    parts.push(body);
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
/// history_enabled=false 时 @history/ 区段标记不可用（对齐 agent.ts:345-356）。
fn build_local_resource_index(workspace_root: &str, archive: &[Value], history_enabled: bool) -> String {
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

    // 两档都没有 grep/read_file（2026-12-27 定案：工具面 terminal-only），
    // 索引头部统一给 terminal 指引——否则模型照着 search="grep" 找工具会扑空。
    let head: Vec<String> = vec![
        "<local_resource_index priority=\"highest\" search=\"terminal rg\" read=\"terminal cat/type\">".to_string(),
        format!("CWD：{workspace_root}"),
        "本地资料优先级：最高。本档没有 grep 与 read_file 工具：内容检索由你自己用 terminal 的 rg 完成（支持任意绝对路径，不限当前工作区），文件读取由你自己用 terminal 的 cat/type 完成（支持任意路径）。检索时先看下面的文件清单；跨项目检索直接给 rg 传绝对路径。只有本地零命中或读取后证据仍不足，才考虑 search_web。本索引是检索建议而非任务要求：当前任务明确要求直接作答或限定范围时，以当前任务为准。".to_string(),
        "下面的 CWD 文件清单只是本项目提示；rg 用绝对路径可检索本机任意目录。".to_string(),
        "读取规则：确认相关后，直接用 terminal 读取命中文件（cat/type，支持绝对路径与行区间）。".to_string(),
    ];
    let mut lines: Vec<String> = head;
    lines.push(format!("项目文件路径（{}{}）：", paths.len(), if paths.len() >= 320 { "+" } else { "" }));
    if paths.is_empty() {
        lines.push("[当前 CWD 暂无可列出文件]".to_string());
    } else {
        lines.extend(paths);
    }
    if history_enabled {
        lines.push(format!("会话历史虚拟路径（{}）：", history_paths.len()));
        if history_paths.is_empty() {
            lines.push("[当前会话历史资料库为空]".to_string());
        } else {
            lines.extend(history_paths);
        }
    } else {
        lines.push("会话历史虚拟路径：用户已关闭会话历史读取".to_string());
    }
    lines.push("论文缓存虚拟路径：@papers/<grep 返回的 cacheId>.txt".to_string());
    lines.push("</local_resource_index>".to_string());
    lines.join("\n")
}

/// 会话历史归档检索（对齐 grepConversationHistoryArchive）：分词计分、
/// 按分数与新旧排序，命中带前后各 1 行窗口与可续读的虚拟路径。
pub fn grep_conversation_history_archive(archive: &[Value], query: &str, limit: usize, desc: bool) -> String {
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

/// 比例可选项提取（对齐 generateImageToolDefinition 的 ratioOptions）：
/// 优先用 ComfyUI object_info 实抓的 aspectRatioOptions，拿不到时退回工作流 JSON 解析出的选项。
fn image_ratio_options(image_tool: Option<&Value>) -> Vec<String> {
    let from_config = image_tool
        .and_then(|tool| tool.get("aspectRatioOptions"))
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>())
        .filter(|items| !items.is_empty());
    if let Some(items) = from_config {
        return items;
    }
    image_tool
        .and_then(|tool| tool.get("workflow"))
        .and_then(|workflow| workflow.get("aspectRatioOptions"))
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>())
        .unwrap_or_default()
}

/// generate_image 工具定义（对齐 Electron 版 generateImageToolDefinition）：
/// 选中工作流的可配置参数（比例选项、模型、默认步数、尺寸模式）直接内插进描述，
/// AI 无需也不得去读工作流 JSON 文件自行解析。
fn generate_image_tool_definition(image_tool: Option<&Value>) -> Value {
    let workflow = image_tool.and_then(|tool| tool.get("workflow")).filter(|value| value.is_object());
    let ratio_options = image_ratio_options(image_tool);
    let workflow_info = match workflow {
        Some(workflow) => {
            let name = workflow.get("name").and_then(Value::as_str).unwrap_or_default();
            let size_mode = workflow.get("sizeMode").and_then(Value::as_str).unwrap_or_default();
            let size_text = if size_mode == "aspect_ratio" {
                if ratio_options.is_empty() {
                    "Output size is controlled by an aspect-ratio selector node; pass aspect_ratio and megapixels to choose the output size, and aspect_ratio MUST be one of the allowed values listed above — never invent a ratio.".to_string()
                } else {
                    format!(
                        "Output size is controlled by an aspect-ratio selector node whose ONLY allowed aspect_ratio values are: {}; pass aspect_ratio and megapixels to choose the output size, and aspect_ratio MUST be one of the allowed values listed above — never invent a ratio.",
                        ratio_options.join(", ")
                    )
                }
            } else if size_mode == "dimensions" {
                format!(
                    "Output size is controlled by width/height nodes (workflow default {}x{}).",
                    workflow.get("defaultWidth").and_then(Value::as_u64).unwrap_or(1024),
                    workflow.get("defaultHeight").and_then(Value::as_u64).unwrap_or(1024)
                )
            } else {
                "Output size is computed by the workflow node chain; aspect_ratio/megapixels overrides may be ignored.".to_string()
            };
            let checkpoint = workflow.get("selectedModel").or_else(|| workflow.get("defaultModel")).and_then(Value::as_str).unwrap_or_default();
            let steps = workflow.get("selectedSteps").or_else(|| workflow.get("defaultSteps")).and_then(Value::as_u64).unwrap_or(20);
            format!(
                "Active workflow: \"{name}\". All configurable parameters are exposed through this tool's arguments — never read, grep or parse ComfyUI workflow JSON files (such as *.json in the workspace) to discover image settings. {size_text} Checkpoint/model: currently \"{checkpoint}\"; the model always follows the workflow selection (no per-call override). Sampling steps: workflow default {steps} — this is the recommended value; only pass steps when the user explicitly asks for a different step count, otherwise omit it and keep the default."
            )
        }
        None => "No ComfyUI workflow is selected yet; calling this tool returns a configuration hint telling the user to pick one in Settings.".to_string(),
    };
    // 仅当工作流确实带比例选择器（能给出可选清单 enum）时才必填；
    // 没有比例节点的工作流可能用别的尺寸参数，不强求 aspect_ratio。
    let ratio_required_text = if ratio_options.is_empty() {
        "aspect_ratio is optional; when the user does not specify a ratio, pass \"1:1\" explicitly; "
    } else {
        "aspect_ratio is a REQUIRED parameter; you must always provide it on every call, choosing one of the allowed values; "
    };
    let description = format!(
        "Generates images with the local ComfyUI service. {workflow_info} prompts is required: an array of strings where each element is one complete English Prompt (subject, style, lighting, composition details) and produces one image; when the user asks for multiple images, pass multiple array elements — line breaks inside a single element are allowed and kept as part of that Prompt. The aspect ratio, orientation (landscape/portrait/square) and resolution are controlled ONLY by the aspect_ratio parameter — never describe them with words inside the prompt text (do not write \"landscape\", \"portrait\", \"wide\", \"16:9\" or any ratio/orientation wording in prompts); put every such requirement into aspect_ratio instead. {ratio_required_text}megapixels must always be passed on every call; steps is an optional per-call override: aspect_ratio accepts common ratios such as 1:1, 16:9, 9:16, 4:3, 3:4, 3:2, 2:3, 21:9; when the user explicitly asks for a specific ratio, pass that ratio, and when the user does not specify one, always pass aspect_ratio as \"1:1\" explicitly — never omit it and never infer or guess a ratio from the prompt content, because the workflow JSON may have a non-square ratio saved as its own default; megapixels is the total pixel budget, e.g. 1 for 1MP or 4 for roughly 2048x2048; always pass it on every call, and when the user does not specify a resolution, pass 1 explicitly (never omit it); steps overrides sampling steps ONLY when the user explicitly requests a specific step count — the workflow default is the recommended value, never change it on your own; the model always follows the workflow selection (no per-call override). Generated images are shown to the user automatically; the tool result only returns saved file names."
    );
    let mut required: Vec<Value> = vec![json!("prompts")];
    if !ratio_options.is_empty() {
        required.push(json!("aspect_ratio"));
    }
    let mut aspect_ratio_property = json!({
        "type": "string",
        "description": "The image aspect ratio. This is the ONLY way to set orientation/shape — never put ratio or orientation words in prompts. Pick one of the allowed values declared by the workflow; when the user does not specify a ratio, always pass \"1:1\" explicitly."
    });
    if !ratio_options.is_empty() {
        aspect_ratio_property["enum"] = json!(ratio_options);
    }
    json!({
        "type": "function",
        "function": {
            "name": "generate_image",
            "description": description,
            "parameters": {
                "type": "object",
                "required": required,
                "properties": {
                    "prompts": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "One or more complete English image Prompts describing ONLY the visual content (subject, style, lighting, composition); each array element is one Prompt and produces one image, so pass multiple elements for multiple images. NEVER include aspect ratio, orientation or resolution info here — do not write \"16:9\", \"landscape\", \"portrait\", \"wide\", \"1920x1080\" or any size wording in prompts; put those in the aspect_ratio parameter instead."
                    },
                    "aspect_ratio": aspect_ratio_property,
                    "megapixels": {
                        "type": "number",
                        "description": "Total pixel budget in megapixels, e.g. 1 for 1024x1024-class output, 4 for roughly 2048x2048; always pass it on every call; when the user does not specify a resolution, pass 1 explicitly (never omit it)"
                    },
                    "steps": {
                        "type": "number",
                        "description": "Optional sampling steps override (1-200). The workflow default is the recommended value — only pass this when the user explicitly asks for a different step count; otherwise omit it."
                    }
                },
                "additionalProperties": false
            }
        }
    })
}

/// prompts 参数归一（对齐 normalizeImagePrompts）：Schema 声明为字符串数组，
/// 每个数组元素即一条完整 Prompt，元素内部的换行只是排版，原样保留。
/// 弱模型仍可能传整段字符串（或旧版 prompt 字段）：此时整段视为单条 Prompt。
fn normalize_image_prompts(args: &Value) -> Vec<String> {
    let raw = args.get("prompts").cloned().or_else(|| args.get("prompt").cloned());
    let items: Vec<Value> = match raw {
        Some(Value::Array(array)) => array,
        Some(other) => vec![other],
        None => Vec::new(),
    };
    items
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .collect()
}

/// 模型常把比例/尺寸词误写进 prompts（如 "16:9 landscape"、"1920x1080"）。
/// 从提示词里兜底提取第一个 W:H / WxH 比例（兼容全角冒号与乘号），
/// 供 aspect_ratio 缺省时还原模型的尺寸意图，避免画布被默认方图吞掉。
fn extract_aspect_ratio_from_prompts(prompts: &[String]) -> String {
    for prompt in prompts {
        let chars: Vec<char> = prompt.chars().collect();
        let mut index = 0;
        while index < chars.len() {
            if !chars[index].is_ascii_digit() {
                index += 1;
                continue;
            }
            let mut end = index;
            while end < chars.len() && (chars[end].is_ascii_digit() || chars[end] == '.') {
                end += 1;
            }
            let left: String = chars[index..end].iter().collect();
            let mut cursor = end;
            while cursor < chars.len() && chars[cursor].is_whitespace() {
                cursor += 1;
            }
            if cursor < chars.len() && matches!(chars[cursor], ':' | '：' | 'x' | 'X' | '×' | '✕') {
                let mut right_start = cursor + 1;
                while right_start < chars.len() && chars[right_start].is_whitespace() {
                    right_start += 1;
                }
                let mut right_end = right_start;
                while right_end < chars.len() && (chars[right_end].is_ascii_digit() || chars[right_end] == '.') {
                    right_end += 1;
                }
                if right_end > right_start {
                    let right: String = chars[right_start..right_end].iter().collect();
                    return format!("{left}:{right}");
                }
            }
            index = end;
        }
    }
    String::new()
}

/// 把模型传来的宽高比映射到工作流节点实际接受的选项标签（如 "1:1" → "1:1 (Square)"）。
/// 工作流没有比例选项时原样透传，由 ComfyUI 自行校验（对齐 resolveWorkflowAspectRatio）。
fn resolve_workflow_aspect_ratio(options: &[String], requested: &str) -> String {
    if options.is_empty() {
        return requested.to_string();
    }
    let normalize = |value: &str| value.trim().to_lowercase();
    let target = normalize(requested);
    if let Some(exact) = options.iter().find(|option| normalize(option) == target) {
        return exact.clone();
    }
    let prefix = target.split(' ').next().unwrap_or_default().to_string();
    if let Some(by_prefix) = options.iter().find(|option| normalize(option).starts_with(prefix.as_str())) {
        return by_prefix.clone();
    }
    requested.to_string()
}

/// 按宽高比与像素预算换算实际宽高（对齐 aspectResolution，与设置界面同一套算法），
/// 保证比例真正落到出图尺寸，而不是沿用工作流 JSON 里存的非方图默认值。
fn aspect_resolution(aspect_ratio: &str, megapixels: f64, multiple: f64) -> Option<(u64, u64)> {
    let mut parts = aspect_ratio.split(':');
    let width_ratio: f64 = parts.next()?.trim().parse().ok()?;
    let height_ratio: f64 = parts.next()?.trim().parse().ok()?;
    if width_ratio <= 0.0 || height_ratio <= 0.0 {
        return None;
    }
    let safe_multiple = (multiple.round() as i64).max(1) as f64;
    let total_pixels = megapixels.max(0.1) * 1024.0 * 1024.0;
    let scale = (total_pixels / (width_ratio * height_ratio)).sqrt();
    let width = (((width_ratio * scale) / safe_multiple).round() * safe_multiple).max(safe_multiple) as u64;
    let height = (((height_ratio * scale) / safe_multiple).round() * safe_multiple).max(safe_multiple) as u64;
    Some((width, height))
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
pub fn describe_tool_call(name: &str, args: &Value, history_enabled: bool) -> (String, String) {
    // grep 的范围参数在 normalize 后是 include_pattern（path 别名已在
    // normalize_tool_args 里并入）；find_path 的模式参数是 pattern（glob 是旧别名）。
    let path_value = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| args.get("include_pattern").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()))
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
            let glob = {
                let primary = take_text(args.get("pattern"));
                if primary.is_empty() {
                    take_text(args.get("glob"))
                } else {
                    primary
                }
            };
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

    // 同会话替换：运行中再发第二条消息会起第二个循环，两个循环共享同一条
    // 会话账本（每轮 register 写回）互相投喂上下文、越滚越大（实测 6k 自喂到
    // 166k），而渲染层 stop 只打 conversationPendings[0]（最老一条），其余循环
    // 变成服务端幽灵一直烧卡。新循环启动前把同会话所有未结束的 live 会话
    // 一并置停——账本带着旧循环的消息，新循环从那里续上。
    let new_conversation_id = request
        .get("session")
        .and_then(|session| session.get("conversationId"))
        .and_then(Value::as_str)
        .or_else(|| request.get("conversationId").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string();
    if !new_conversation_id.is_empty() {
        let stale_request_ids: Vec<String> = state
            .live_sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(id, session)| {
                session.conversation_id == new_conversation_id
                    && session.finished_at.is_none()
                    && **id != request_id
            })
            .map(|(id, _)| id.clone())
            .collect();
        for stale_id in &stale_request_ids {
            state.stop_flag(stale_id).store(true, Ordering::SeqCst);
        }
    }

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
        UserFileEditState { workspace_root: workspace_root.clone(), locks: HashMap::new() },
    );
    // 本轮已读登记随请求重置（write_file 覆盖守卫的 readFilePaths 对齐面）。
    clear_read_file_marks(&workspace_root);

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
    // 整理请求流式期间同样上报实时进度：预填充/解码速率与 live 占用随帧刷新，
    // 计数条不再冻结在压缩前的旧值（数据源与正常轮次同源：/metrics + /slots 轮询）。
    // 展示口径叠加任务级基线（输入/输出/缓存累计）但不入账：整理请求的账由流尾 record_usage 一次性记。
    let (prompt_base, output_base, cached_base) = tracker.compaction_display_base();
    let limit_tokens_for_progress = tracker
        .latest_context_state()
        .and_then(|state| state.get("limitTokens"))
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .unwrap_or_else(|| crate::llm::effective_context_limit(model));
    let mut on_compaction_progress = move |usage: Value| {
        let mut display = usage.clone();
        if let Some(object) = display.as_object_mut() {
            object.remove("_live_cached");
        }
        let round_prompt = display.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let round_completion = display.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        let round_cached = display.get("cachedPromptTokens").and_then(Value::as_u64).unwrap_or(0);
        let prompt_total = round_prompt + prompt_base;
        let completion_total = round_completion + output_base;
        display["promptTokens"] = json!(prompt_total);
        display["completionTokens"] = json!(completion_total);
        display["totalTokens"] = json!(prompt_total + completion_total);
        if round_cached + cached_base > 0 {
            display["cachedPromptTokens"] = json!((round_cached + cached_base).min(prompt_total));
        }
        let prompt = usage.get("promptTokens").and_then(Value::as_u64).unwrap_or(0);
        let completion = usage.get("completionTokens").and_then(Value::as_u64).unwrap_or(0);
        emit_agent_event(app, state, request_id, json!({
            "type": "context",
            "usage": display,
            "contextState": {
                "usedTokens": prompt + completion,
                "limitTokens": limit_tokens_for_progress,
                "estimated": usage.get("estimated").and_then(Value::as_bool).unwrap_or(false),
                "compacting": true,
                "updatedAt": now_ms()
            }
        }));
    };
    match crate::llm::compact_context_epoch(model, messages, stop_flag, &mut on_compaction_progress).await {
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
    // limitTokens 兜底：latest 携带 0（历史缺陷）时回落到模型窗口，
    // 保证圆环分母与压缩触发分母同源。
    let limit_tokens = tracker
        .latest_context_state()
        .and_then(|state| state.get("limitTokens"))
        .and_then(Value::as_u64)
        .filter(|value| *value > 0)
        .unwrap_or_else(|| crate::llm::effective_context_limit(model));
    // usedTokens：压缩前的实测值已失效，按压缩后的消息集估算真实占用，
    // 标记 estimated，等下一次请求的 live 实测（≤250ms）覆盖。
    let estimated_used = crate::llm::estimate_messages_context_tokens(messages);
    // 压缩/截断后刷新 latest：请求前重算读取 latest.usedTokens——不刷新会读到
    // 压缩前的高值，导致下一轮重复压缩/截断。
    tracker.note_context_after_compaction(estimated_used, limit_tokens);
    emit_agent_event(app, state, request_id, json!({
        "type": "context",
        "usage": tracker.visible_usage(),
        "contextState": {
            "usedTokens": estimated_used,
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
        .unwrap_or("smart")
        .to_string();
    let terminal_shell = request
        .get("terminalShell")
        .and_then(Value::as_str)
        .unwrap_or("pwsh7")
        .to_string();
    // 消息数组（对齐 agent.ts runAgent）：system + 原始 role 历史
    // + 本轮任务消息。objective 必须作为最后一条 user 消息出现，
    // 否则模型看到的对话结尾仍是上一轮旧请求，会回答历史问题。
    let objective = request.get("objective").and_then(Value::as_str).unwrap_or_default();
    let system_prompt = build_system_prompt(request);
    // ── 全链路追踪：请求入口 ──
    crate::llm::trace(&format!(
        "[agent.start] objective={} | conv={} | permissionMode={} | ws={} | historyEnabled={} | webSearch={} | skills={} | contextMessages={} | attachments={}",
        crate::llm::trace_cut(objective, 120),
        request.get("session").and_then(|s| s.get("conversationId")).and_then(Value::as_str).unwrap_or("?"),
        permission_mode,
        workspace_root,
        request.get("historyEnabled").and_then(Value::as_bool).unwrap_or(true),
        request.get("webSearch").and_then(Value::as_bool).unwrap_or(true),
        request.get("skills").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
        request.get("contextMessages").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
        request.get("attachments").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
    ));
    crate::llm::trace(&format!("[system_prompt] {} chars: {}", system_prompt.len(), crate::llm::trace_cut(&system_prompt, 400)));
    let mut messages: Vec<Value> = vec![json!({ "role": "system", "content": system_prompt })];
    for message in request
        .get("contextMessages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .iter()
    {
        // 自然消息流（对齐 opencode）：历史按原始 role 直送，不再包 completed 标记。
        messages.push(crate::llm::context_message_to_llm(message));
    }

    // 本轮任务消息：附件 + 域名限定 + 宿主时间全部拼在任务消息尾部（对齐 currentTaskMessage）。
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
    let mut current_task_content = format!("{objective}{attachment_text}{attachment_files}");
    current_task_content.push_str(&format!("\n\n{restricted_web_instruction}"));
    current_task_content.push_str(&format!("\n\n{}", host_time_context()));
    let mut current_task_message = json!({ "role": "user", "content": current_task_content });
    if !attachment_images.is_empty() {
        current_task_message["images"] = json!(attachment_images);
    }
    // 会话账本续用（对齐 agent.ts ~3623-3661）：命中时丢弃刚重建的散文历史，
    // 改以上轮完整数组为底——账本携带全部 tool_calls 与 tool 结果，只刷新首部
    // system、清理旧 boundary、补悬空 tool 回合收尾，再追加本轮任务。渲染层
    // 历史只有散文（role+content），没有账本的话每次新消息模型都会失去工具
    // 调用记忆，只剩悬空的「我打算查 X」范本没有结论，从头重新探索。
    // 对齐 agent.ts ~3556：agent 模式的 conversationId 嵌在 session 里
    // （chat.start 的 payload 才是顶层），读错路径会让键恒空——账本与前缀
    // 冻结在所有会话上空转，前缀缓存也永不命中。
    let conversation_key = request
        .get("session")
        .and_then(|session| session.get("conversationId"))
        .and_then(Value::as_str)
        .or_else(|| request.get("conversationId").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string();
    let ledger_key = if conversation_key.is_empty() { String::new() } else { format!("agent:{conversation_key}") };
    // 连续上下文恒开启：账本携带全部 tool_calls 与 tool 结果，前缀逐字节延续。
    let continued_ledger = if !ledger_key.is_empty() {
        crate::llm::take_conversation_ledger(&ledger_key)
    } else {
        None
    };
    let ledger_hit_for_trace = continued_ledger.is_some();
    if let Some(mut ledger) = continued_ledger {
        // 就地刷新首部 system（对齐 agent.ts ~3648-3649）
        if let Some(object) = ledger.first_mut().and_then(Value::as_object_mut) {
            object.insert("content".into(), json!(system_prompt));
        }
        crate::llm::strip_stale_turn_boundaries(&mut ledger);
        // 上轮若停在孤立 tool 结果（被停止在工具步骤），补 assistant 占位闭合协议；
        // 不补的话部分模型会把这条占位语义照抄成自己的回复。
        crate::llm::close_dangling_tool_turn(&mut ledger);
        // 轮次边界：标记历史与本轮的分界，让模型只专注最新任务。
        ledger.push(json!({ "role": "system", "content": TURN_BOUNDARY_SYSTEM_TEXT }));
        ledger.push(current_task_message);
        messages = ledger;
    } else {
        // 新会话（无 ledger）：对齐 Electron `continuedAgentLedger ?? [system, ...history, TURN_BOUNDARY, currentTask]`
        // ——此前这里漏了 push，导致新会话的 objective + 附件根本到不了模型！
        // 轮次边界：与续用分支对齐，当前任务前插边界 system 段。
        messages.push(json!({ "role": "system", "content": TURN_BOUNDARY_SYSTEM_TEXT }));
        messages.push(current_task_message);
    }
    if !ledger_key.is_empty() {
        crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
        crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
    }
    // ── 全链路追踪：messages 数组构建结果 ──
    {
        let ledger_hit = ledger_hit_for_trace;
        crate::llm::trace(&format!(
            "[messages] ledger_key={} | ledger_hit={} | count={} |",
            ledger_key, ledger_hit, messages.len()
        ));
        for (index, message) in messages.iter().enumerate() {
            let role = message.get("role").and_then(Value::as_str).unwrap_or("?");
            let content = message.get("content").and_then(Value::as_str).unwrap_or("");
            crate::llm::trace(&format!("  [{index}] {role}: {}", crate::llm::trace_cut(content, 100)));
        }
    }

    // 工具面按权限模式裁剪；generate_image 与 update_tasks 始终注册
    // （generate_image 配置缺省时调用返回提示；update_tasks 对齐 agent.ts，
    // 在 runAgent 内无条件注册——系统提示词各权限档都承诺了它）。
    let mut tool_names: Vec<String> = crate::tools::tools_for_permission(&permission_mode)
        .iter()
        .map(|name| name.to_string())
        .collect();
    tool_names.push("generate_image".to_string());
    tool_names.push("update_tasks".to_string());
    let mut tools: Vec<Value> = crate::tools::tool_definitions(&tool_names, &terminal_shell)
        .as_array()
        .cloned()
        .unwrap_or_default();
    tools.push(generate_image_tool_definition(request.get("imageTool")));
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
    // 历史恒随上下文连续携带（最近 N 条原文进 prompt）；historyEnabled 只决定
    // 归档是否额外作为 grep 检索目标（@history/ 虚拟路径 + grep 结果并入）。
    let history_enabled = request.get("historyEnabled").and_then(Value::as_bool).unwrap_or(true);
    let history_archive: Vec<Value> = if history_enabled {
        request
            .get("contextMessages")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    // 恒建索引：CWD 文件清单是模型唯一的文件感知来源，新会话归档为空但索引
    // 必须在（Electron 原版恒建；移植版曾把整个索引门在归档非空上，模型被问
    // 「哪些文件没使用」时手里没有清单，只能凭空幻觉路径）。归档为空时索引
    // 自然只有文件清单、没有 @history/ 区段。
    let local_resource_index = Some(build_local_resource_index(&workspace_root, &history_archive, history_enabled));

    // 工具结果预算（对齐 toolResultCharBudget）：按模型窗口折算，未知窗口取保守值。
    let tool_result_budget = crate::tools::tool_result_char_budget(crate::llm::effective_context_limit(&model));

    // Electron 版没有「Agent 已启动」状态块（渲染层会把 status 事件转成 operation 块），
    // 这里不发射，保持 UI 交互一致。

    let mut tracker = crate::llm::ContextTracker::new();
    // 开场基线：上一轮服务端实测 prompt/cached（真实值，非估算）。新消息第一轮
    // 瘦身/压缩判定与环显示都停留在它上面，本轮 live 实测到达后立即覆盖。
    // 仅当本会话已有账本（同一会话延续）时才 seed：基线语义是「同一会话上一轮」，
    // 新会话没有上一轮，沿用 cache.json 会让环开局停在高占用，制造旧上下文被带入的错觉。
    if ledger_hit_for_trace {
        if let Some((base_prompt, base_cached, _)) = crate::llm::server_cache_baseline_for(&conversation_key) {
            tracker.seed_measured_baseline(base_prompt, base_cached);
        }
    }
    // 上下文窗口溢出的客户端自救次数（对齐 contextWindowSlides）；成功一轮后归零。
    let mut context_window_slides = 0usize;
    // 实时占用≥85% 触发的「中断→压缩→重发」次数；超过 2 次不再中断，防压缩压不下去时无限循环。
    let mut compaction_interrupts = 0u32;
    // 实时占用超出 100% 触发的「中断→截断→重发」次数；上限 2 次，防截断压不下去时无限循环。
    let mut truncation_interrupts = 0u32;
    // 重复/语义循环打断后的「截断→收尾提示→重发」次数；仅计数（状态展示用），
    // 不设上限——一直重发直到模型给出结果或用户停止。
    let mut repetition_nudges = 0u32;
    // 跨轮工具调用死循环检测的上一轮签名（对齐 Electron 版 lastToolCallSignature）。
    let mut last_tool_call_signature: Option<String> = None;
    // 语义化死循环检测：（工具名+主目标）→ 连续出现轮数。
    let mut probe_streaks: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for round in 0..MAX_AGENT_ROUNDS {
        if stop_flag.load(Ordering::SeqCst) {
            // 轮末回写：最终/部分回答已推入 messages，账本必须与渲染层展示一致，
            // 否则下一轮续用会缺 assistant 轮，模型把历史当成未回答的问题全部重答。
            if !ledger_key.is_empty() {
                crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
                crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
            }
            return Ok(tracker.visible_usage());
        }
        tracker.reset_round();

        // 轮次间消费引导队列：注入 <user_guidance> 后重新请求。
        // 先清打断闩锁再排空：轮次间隙到达的补充已在此注入；闩锁若残留，
        // 本轮流式会在第一次迭代就空打断一次。轮中到达的补充会重新置位闩锁。
        state.guidance_flag(&request_id).store(false, Ordering::SeqCst);
        let guidance = drain_guidance(&state, &request_id);
        if !guidance.is_empty() {
            inject_guidance_messages(&mut messages, &guidance);
        }

        // 事件驱动统一触发器：每次请求前重算 f(used, limit)。活窗口或占用任一变化，
        // Compact → 先压缩再发请求；Truncate → 先截断再发请求。唯一判定入口，与流内/轮末同源。
        {
            let live_limit = crate::llm::effective_context_limit(&model);
            let last_used = tracker.latest_context_state()
                .and_then(|state| state.get("usedTokens"))
                .and_then(Value::as_u64).unwrap_or(0);
            match crate::llm::evaluate_context_pressure(last_used, live_limit) {
                crate::llm::ContextPressure::Compact => {
                    tracker.compaction_pending = true;
                    compact_before_next_model_request(app, state, &request_id, &mut messages, &model, &mut tracker, stop_flag.clone()).await;
                }
                crate::llm::ContextPressure::Truncate => {
                    let removed = crate::llm::truncate_context_over_budget(&mut messages, live_limit);
                    let estimated_used = crate::llm::estimate_messages_context_tokens(&messages);
                    tracker.note_context_after_compaction(estimated_used, live_limit);
                    if removed > 0 {
                        emit_agent_event(app, state, &request_id, json!({
                            "type": "status",
                            "title": "上下文超出窗口 · 已截断",
                            "content": format!("实测占用超出活窗口 100%，已丢弃并归档最早的 {removed} 条消息，后续请求只携带保留内容。")
                        }));
                    }
                }
                crate::llm::ContextPressure::Normal => {}
            }
        }

        // 账本随轮次回写（Electron 靠 JS 数组引用共享，Rust 需显式写回）：
        // 账本必须携带完整的工具调用记录，否则停止/重发后模型只剩散文历史。
        if !ledger_key.is_empty() {
            crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
            crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
        }

        // 请求副本的固定位置注入（对齐 agent.ts requestMessages + 前缀缓存修复）：
        // 本地资料索引 + Skill 提醒插在「第一条 user 消息（current_task）之后」，
        // 不追加在末尾——追加在末尾时 INDEX 的位置随每轮 messages 增长而后移，
        // 渲染后的 token 序列在 current_task 之后立即分叉（INDEX vs assistant），
        // 服务端前缀缓存每轮只命中 history 段就断了。固定在 task 之后，
        // 每轮的新消息（assistant/tool）追加在 INDEX 之后，前缀只增不改，缓存逐轮爬坡。
        //
        // 关键：用 rposition（最后一条 user）而不是 position（第一条 user）——
        // runtime_web_status 注入也是 user 消息，每注入一条 rposition 就后移，
        // INDEX 位置跟着漂移 → 前缀分叉 → 缓存全丢。改用「第一条 user 之后」
        // 固定锚点：current_task 是 messages 账本里第一条 user，永远不变，
        // INDEX 永远插在 [1]（current_task 之后），后续 user 消息（web_status）
        // 追加在末尾不影响 INDEX 位置。
        let mut request_messages = messages.clone();
        {
            let insert_at = request_messages.iter().position(|m| {
                m.get("role").and_then(Value::as_str) == Some("user")
            }).map(|pos| pos + 1).unwrap_or(request_messages.len());
            let mut extras: Vec<Value> = Vec::new();
            if let Some(index_text) = &local_resource_index {
                extras.push(json!({ "role": "user", "content": index_text }));
            }
            if let Some(reminder) = crate::tools::skill_reminder_block(
                request.get("skills").unwrap_or(&json!([])),
            ) {
                extras.push(json!({ "role": "user", "content": reminder }));
            }
            if !extras.is_empty() {
                // 已经钉过的位置（上一轮的 request_messages 可能已含 INDEX）不重复插入：
                // 只在 messages 账本里没有 INDEX 时才插入（账本不含 INDEX，安全）。
                for (offset, extra) in extras.into_iter().enumerate() {
                    request_messages.insert(insert_at + offset, extra);
                }
            }
        }
        // ── 全链路追踪：每轮请求副本 ──
        {
            let last_user = request_messages.iter().rev()
                .find(|m| m.get("role").and_then(Value::as_str) == Some("user"))
                .and_then(|m| m.get("content").and_then(Value::as_str))
                .unwrap_or("");
            crate::llm::trace(&format!(
                "[round {round}] request_messages={} | tools={} | last_user: {}",
                request_messages.len(),
                tools_value.as_array().map(|a| a.len()).unwrap_or(0),
                crate::llm::trace_cut(last_user, 250),
            ));
        }

        // 会话提示词前缀缓存（对齐 takeConversationPrefix/pinConversationPrefix）：
        // 同会话首轮生成一次后永久复用，服务端前缀缓存逐字节持续命中。
        let prefix_key = conversation_key.as_str();
        if !prefix_key.is_empty() {
            if let Some(prefix) = crate::llm::take_conversation_prefix(prefix_key) {
                let system_content = prefix.get("systemContent").and_then(Value::as_str).unwrap_or_default();
                let pinned_tools = prefix.get("tools").cloned().unwrap_or(json!([]));
                if let Some(object) = request_messages.first_mut().and_then(|message| message.as_object_mut()) {
                    object.insert("content".into(), json!(system_content));
                }
                tools_value = pinned_tools;
            } else {
                crate::llm::pin_conversation_prefix(
                    prefix_key,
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
        let guidance_flag = state.guidance_flag(&request_id);
        let stream_result = match crate::llm::stream_chat_completion(
            &model,
            &request_messages,
            Some(&tools_value),
            false,
            None,
            "auto",
            stop_flag.clone(),
            Some(&guidance_flag),
            &mut move |content| {
                emit_agent_event(&chunk_app, state_clone, &chunk_id, json!({ "type": "chunk", "content": content }));
            },
            &mut move |content| {
                emit_agent_event(&reasoning_app, state_clone, &reasoning_id, json!({ "type": "reasoning", "content": content }));
            },
            &mut on_usage_progress,
            // 流内循环检测命中：warning=疑似（只报状态、不打断、不置闩锁），
            // interrupt=确认（置闩锁 + 报状态，llm.rs 截断返回）。
            // kind="semantic" 为换词打转式语义循环（逐字 n-gram 对其失明）。
            &mut move |detection: &crate::repetition::RepetitionDetection| {
                let warning = detection.level == "warning";
                let detail = if detection.kind == "semantic" {
                    format!(
                        "远隔思考片段用词重合度 {:.0}%、包含度 {:.0}%",
                        detection.duplicate_ratio * 100.0,
                        detection.repeated_coverage * 100.0
                    )
                } else if detection.period_tokens > 0 {
                    format!(
                        "周期 {} token 的片段连续 {} 次逐字重复",
                        detection.period_tokens,
                        if warning { 2 } else { 3 }
                    )
                } else {
                    format!(
                        "n-gram 重复率 {:.0}%、覆盖率 {:.0}%",
                        detection.duplicate_ratio * 100.0,
                        detection.repeated_coverage * 100.0
                    )
                };
                if !warning {
                    state_clone.repetition_flag(&repetition_id).store(true, Ordering::SeqCst);
                    // 检测详情随闩锁入库：收尾重发时告诉模型「哪里错了」。
                    state_clone.note_repetition(&repetition_id, detail.clone());
                }
                let (title, content) = if warning {
                    (
                        "疑似循环 · 持续观察".to_string(),
                        format!(
                            "流式{}通道{}：先不打断，继续观察；确认成环将自动截断。",
                            detection.channel, detail
                        ),
                    )
                } else if detection.kind == "semantic" {
                    (
                        "检测到语义循环 · 已自动打断".to_string(),
                        format!(
                            "流式{}通道{}：换词打转式死循环，逐字 n-gram 检测对其失明，已按语义判定打断本次生成。",
                            detection.channel, detail
                        ),
                    )
                } else {
                    (
                        "检测到重复输出 · 已自动打断".to_string(),
                        format!("流式{}通道{}，运行时已自动打断本次生成。", detection.channel, detail),
                    )
                };
                emit_agent_event(app, state_clone, &repetition_id, json!({
                    "type": "status",
                    "title": title,
                    "content": content
                }));
            },
            &conversation_key,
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
        // ── 全链路追踪：模型返回 ──
        {
            let tool_names: Vec<String> = stream_result.tool_calls.iter().filter_map(|call| {
                call.get("name").and_then(Value::as_str).map(String::from)
            }).collect();
            crate::llm::trace(&format!(
                "[round {round} result] content({}): {} | reasoning({}): {} | tools: [{}]",
                stream_result.content.len(),
                crate::llm::trace_cut(&stream_result.content, 250),
                stream_result.reasoning.len(),
                crate::llm::trace_cut(&stream_result.reasoning, 250),
                tool_names.join(", "),
            ));
        }
        context_window_slides = 0;
        // 轮末终值：入账 + contextState 事件（对齐 completion.contextTokens 后的 onEvent）。
        if let Some(context_state) = tracker.finish_round(&model, stream_result.usage.as_ref()) {
            emit_agent_event(app, state, &request_id, json!({ "type": "context", "usage": tracker.visible_usage(), "contextState": context_state }));
        }
        if stop_flag.load(Ordering::SeqCst) {
            // 部分答案写回账本：渲染层展示了它，账本不能缺。
            if !stream_result.content.is_empty() || !stream_result.reasoning.is_empty() {
                let mut partial = json!({ "role": "assistant", "content": stream_result.content });
                if !stream_result.reasoning.is_empty() {
                    partial["reasoning_content"] = json!(stream_result.reasoning);
                }
                messages.push(partial);
            }
            // 轮末回写：最终/部分回答已推入 messages，账本必须与渲染层展示一致，
            // 否则下一轮续用会缺 assistant 轮，模型把历史当成未回答的问题全部重答。
            if !ledger_key.is_empty() {
                crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
                crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
            }
            return Ok(tracker.visible_usage());
        }
        // 流内循环检测命中：截断 → 告诉模型具体哪里错（检测详情）→ 原地重发。
        // 此前两处各自消费闩锁：本处（无详情恢复快照）先消费，收尾处的 nudge
        // 永远拿不到闩锁（生产会话 51851566 实测单条消息 21 次截断、模型
        // 从不知道哪里错）。现合并为单点：带检测详情 + 严禁死循环指令，
        // 不设上限——一直重发直到模型给出结果或用户停止。
        // 放在工具调用之前：被截断的这一轮没产出完整工具调用，不执行也不入账。
        if state.take_repetition(&request_id) {
            let note = state
                .take_repetition_note(&request_id)
                .unwrap_or_else(|| "未携带检测详情".to_string());
            // 本轮部分输出写回账本（渲染层已展示它，账本不能缺）。
            if !stream_result.content.is_empty() || !stream_result.reasoning.is_empty() {
                let mut partial = json!({ "role": "assistant", "content": stream_result.content.clone() });
                if !stream_result.reasoning.is_empty() {
                    partial["reasoning_content"] = json!(stream_result.reasoning.clone());
                }
                messages.push(partial);
            }
            repetition_nudges += 1;
            messages.push(json!({
                "role": "user",
                "content": format!(
                    "<runtime_interruption>本轮生成被运行时截断：检测到死循环。\n检测详情：{note}\n你哪里错了：在同一段权衡/同一段落上反复打转，没有推进新信息。\n严禁死循环：下一轮禁止从头重新权衡、禁止复述已有思考、禁止逐字重复上一轮段落——直接选定一个方案执行，或基于已有结果给出最终回答。</runtime_interruption>"
                )
            }));
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": format!("截断收尾 · 原地重发（第 {repetition_nudges} 次）"),
                "content": format!("死循环已截断（{note}），注入收尾指令要求模型立即给出结果。")
            }));
            continue;
        }
        // 用户补充消息打断生成：注入补充并原地重发本轮。先清闩锁再排空，
        // 排空期间新到的补充会重新置位闩锁，由下一轮流式继续消费；
        // 排空为空（竞态）时落回正常流程，部分输出由后续逻辑照常入账。
        if stream_result.guidance_interrupted {
            state.guidance_flag(&request_id).store(false, Ordering::SeqCst);
            let guidance = drain_guidance(&state, &request_id);
            if !guidance.is_empty() {
                if !stream_result.content.is_empty() || !stream_result.reasoning.is_empty() {
                    let mut partial = json!({ "role": "assistant", "content": stream_result.content.clone() });
                    if !stream_result.reasoning.is_empty() {
                        partial["reasoning_content"] = json!(stream_result.reasoning.clone());
                    }
                    messages.push(partial);
                }
                inject_guidance_messages(&mut messages, &guidance);
                emit_agent_event(app, state, &request_id, json!({
                    "type": "status",
                    "title": "收到运行中引导 · 立即处理",
                    "content": "补充消息已送达，已打断当前生成并注入上下文，原地重发一轮。"
                }));
                continue;
            }
        }
        // 实时占用达 85%（服务端实测 prompt+generated）：stream 里已就地打断生成，
        // 用户规则——无论此刻在思考/生成/工具前，只要真实占用过阈值就立刻进压缩逻辑。
        // 部分输出写回账本（与用户停止同法，渲染层已展示它），压缩后原地重发本轮。
        if stream_result.compaction_required {
            if !stream_result.content.is_empty() || !stream_result.reasoning.is_empty() {
                let mut partial = json!({ "role": "assistant", "content": stream_result.content.clone() });
                if !stream_result.reasoning.is_empty() {
                    partial["reasoning_content"] = json!(stream_result.reasoning.clone());
                }
                messages.push(partial);
            }
            if compaction_interrupts < 2 {
                compaction_interrupts += 1;
                tracker.compaction_pending = true;
                compact_before_next_model_request(
                    app, state, &request_id, &mut messages, &model, &mut tracker, stop_flag.clone(),
                )
                .await;
                continue;
            }
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": "压缩后占用仍超阈值",
                "content": "已中断并压缩两次，实测占用仍未降到阈值以下，本轮不再中断，继续正常执行。"
            }));
        }

        // 实时占用超出 100%（服务端实测 prompt+generated）：stream 里已就地打断生成。
        // 用户规则——只要真实占用超出窗口就立刻进截断逻辑。部分输出写回账本，
        // 截断后原地重发本轮；上限 2 次防截断压不下去时无限循环。
        if stream_result.truncation_required {
            if !stream_result.content.is_empty() || !stream_result.reasoning.is_empty() {
                let mut partial = json!({ "role": "assistant", "content": stream_result.content.clone() });
                if !stream_result.reasoning.is_empty() {
                    partial["reasoning_content"] = json!(stream_result.reasoning.clone());
                }
                messages.push(partial);
            }
            if truncation_interrupts < 2 {
                truncation_interrupts += 1;
                let live_limit = crate::llm::effective_context_limit(&model);
                let removed = crate::llm::truncate_context_over_budget(&mut messages, live_limit);
                let estimated_used = crate::llm::estimate_messages_context_tokens(&messages);
                tracker.note_context_after_compaction(estimated_used, live_limit);
                emit_agent_event(app, state, &request_id, json!({
                    "type": "status",
                    "title": format!("上下文超出窗口 · 已截断（{truncation_interrupts}/2）"),
                    "content": if removed > 0 {
                        format!("实测占用超出活窗口 100%，已丢弃并归档最早的 {removed} 条消息，截断后原地重发。")
                    } else {
                        "实测占用超出活窗口 100%，但没有更早的消息可丢弃，继续执行。".to_string()
                    }
                }));
                continue;
            }
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": "截断后占用仍超阈值",
                "content": "已中断并截断两次，实测占用仍超出 100%，本轮不再中断，继续正常执行。"
            }));
        }

        // 同一轮内逐字相同的工具调用只保留第一项（对齐 dedupeToolCalls）。
        let tool_calls = crate::tools::dedupe_tool_calls(stream_result.tool_calls.clone());
        if tool_calls.is_empty() {
            // 收尾答案写回账本：渲染层永远展示完整信息，账本必须与之一致。
            if !stream_result.content.is_empty() {
                let mut final_message = json!({ "role": "assistant", "content": stream_result.content });
                if !stream_result.reasoning.is_empty() {
                    final_message["reasoning_content"] = json!(stream_result.reasoning);
                }
                messages.push(final_message);
            }
            // 循环截断的收尾重发已由上方单点处理（带检测详情 + 上限 2 次），
            // 此处只剩正常收尾流程。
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
            // 轮末回写：最终/部分回答已推入 messages，账本必须与渲染层展示一致，
            // 否则下一轮续用会缺 assistant 轮，模型把历史当成未回答的问题全部重答。
            if !ledger_key.is_empty() {
                crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
                crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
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
            push_or_replace_recovery(&mut messages, recovery);
            last_tool_call_signature = Some(signature);
            continue;
        }
        last_tool_call_signature = Some(signature);

        // 语义化死循环检测：逐字签名守卫防不住「参数每轮微调」的循环
        // （重写同一脚本、重探同一文件）——同工具+同目标连续 3 轮出现
        // 即视为原地打转，与逐字守卫同样截断丢弃、注入恢复快照。
        let probe_keys: Vec<String> = tool_calls.iter().map(tool_call_probe_key).flatten().collect();
        probe_streaks.retain(|key, _| probe_keys.contains(key));
        for key in &probe_keys {
            *probe_streaks.entry(key.clone()).or_insert(0) += 1;
        }
        if let Some((key, count)) = probe_streaks.iter().find(|(_, count)| **count >= 3) {
            let (tool_name, target) = key.split_once('\u{0}').unwrap_or((key.as_str(), ""));
            emit_agent_event(app, state, &request_id, json!({
                "type": "status",
                "title": "工具调用原地打转 · 截断重发",
                "content": format!("{tool_name} 已连续 {count} 轮重复探测同一目标（第 {round} 轮）：{target}。本轮调用已截断丢弃、未执行；将在当前会话中原地重发并警告模型。")
            }));
            let recovery = format!(
                "运行时状态快照：工具调用原地打转检测命中——{tool_name} 对同一目标（{target}）已连续 {count} 轮重复调用，本轮调用已被程序截断丢弃，未执行。\n警告：该目标已被充分探索，重复探测最多只能再带来一次新信息；请改变策略（换目标、换方法、合并已有结果），或基于已有结果直接给出结论收尾。"
            );
            push_or_replace_recovery(&mut messages, recovery);
            continue;
        }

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

        // 旧思考瘦身已整体移除（原 per-round strip_old_reasoning + evict 内调用）：
        // 渲染层的事件流永远展示完整思考块，模型上下文每轮打洞只会无谓丢失旧推理
        // 记忆、助长重复探索，占位符「（前轮思考已省略）」还会被本地模型当成范本
        // 模仿输出、逐轮自我强化。窗口压力交给 85% 整理 / 滑动窗口。

        // 执行去重后的调用清单：与上方 assistant 消息的 tool_calls 保持一致。
        for call in &tool_calls {
            let name = call.get("name").and_then(Value::as_str).unwrap_or_default().to_string();
            let args = call.get("arguments").cloned().unwrap_or(json!({}));
            let call_id = call.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
            // ── 全链路追踪：工具调用 ──
            crate::llm::trace(&format!(
                "[round {round} tool] {name} args={}",
                crate::llm::trace_cut(&serde_json::to_string(&args).unwrap_or_default(), 200),
            ));
            // 工具执行链上下文（tool_terminal 流式输出用）：登记当前 requestId +
            // tool_call_id + 进度发射器（tool_progress 事件 → 操作块实时追加）。
            crate::tools::set_current_progress_request_id(&request_id);
            crate::agent::set_active_tool_call(&request_id, &call_id);
            {
                let app_clone = app.clone();
                let request_id_clone = request_id.clone();
                let state_clone = state.clone();
                crate::agent::set_tool_progress_emitter(&request_id, Arc::new(move |tool_call_id: &str, output: &str| {
                    emit_agent_event(&app_clone, &state_clone, &request_id_clone, json!({
                        "type": "tool_progress",
                        "toolName": "terminal",
                        "streamKind": "stdout",
                        "toolCallId": tool_call_id,
                        "content": output
                    }));
                }));
            }
            // 展示标题/详情对齐 Electron 版 describeToolCall：操作块显示
            // 「read_file · path」而不是干巴巴的「调用工具 read_file」。
            let (description_title, description_detail) = describe_tool_call(&name, &args, history_enabled);
            emit_agent_event(app, state, &request_id, json!({
                "type": "tool",
                "phase": "start",
                "title": description_title,
                "content": description_detail,
                "toolName": name,
                "toolArgs": args,
                "toolCallId": call_id
            }));

            // 审批策略（2026-12-27 两档定案）：smart = 模型自己用
            // confirm_with_user 判断（纯判断，无后端硬规则）；root = 免审批
            // （且工具面本就没有写类工具）。未知/旧值落保守兜底：写类必审批。
            let mut approved = true;
            let needs_approval = match permission_mode.as_str() {
                "root" => false,
                "smart" => args.get("confirm_with_user").and_then(Value::as_bool).unwrap_or(false),
                _ => crate::tools::is_write_tool(&name),
            };
            if needs_approval {
                approved = request_approval(app, state, &request_id, &name, &args).await?;
            }

            // terminal 工具让位检查器（对齐 Electron takeManualGenerationInterrupt）：
            // 命令运行期间用户补充消息到达（引导队列非空或打断闩锁置位）时提前返回。
            if name == "terminal" {
                let state_ref = state.clone();
                let request_id_clone = request_id.clone();
                let checker: Arc<dyn Fn() -> bool + Send + Sync> = Arc::new(move || {
                    let has_guidance = state_ref
                        .guidance_queues
                        .lock()
                        .ok()
                        .and_then(|queues| queues.get(&request_id_clone).cloned())
                        .map(|queue| queue.lock().map(|q| !q.is_empty()).unwrap_or(false))
                        .unwrap_or(false);
                    let has_interrupt = state_ref
                        .repetition_interrupts
                        .lock()
                        .ok()
                        .and_then(|flags| flags.get(&request_id_clone).cloned())
                        .map(|flag| flag.load(Ordering::SeqCst))
                        .unwrap_or(false);
                    has_guidance || has_interrupt
                });
                crate::tools::set_terminal_yield_checker(&request_id, checker);
            }

            let output = if !approved {
                Err("用户拒绝了本次操作".to_string())
            } else if name == "generate_image" {
                run_generate_image(app, state, request, &workspace_root, &args, &call_id).await
            } else if name.starts_with("mcp__") {
                // MCP 工具分发：走 McpManager.call_tool。
                match &mcp_manager {
                    Some(manager) => manager.call_tool(&name, args.clone()).await,
                    None => Err(format!("MCP 管理器未初始化：{name}")),
                }
            } else if name == "update_tasks" {
                run_update_tasks(app, state, &request_id, &args)
            } else if matches!(name.as_str(), "write_file" | "edit_file" | "create_file" | "replace_lines" | "insert_lines" | "multi_edit") {
                // 用户手改锁：写入前检查，被锁文件拒绝并提示重读。
                match args.get("path").and_then(Value::as_str) {
                    Some(path) => match check_user_edit_lock(&workspace_root, path) {
                        Ok(()) => crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, &allowed_hosts, &history_archive, &terminal_shell).await,
                        Err(error) => Err(error),
                    },
                    None => crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, &allowed_hosts, &history_archive, &terminal_shell).await,
                }
            } else if name == "read_file" {
                // 重读成功后解除该文件的手改锁（对齐 acknowledgeUserFileEditLock）。
                let output = crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, &allowed_hosts, &history_archive, &terminal_shell).await;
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
                crate::tools::execute_tool_with_sources(&workspace_root, &name, &args, &allowed_hosts, &history_archive, &terminal_shell).await
            };

            let (ok, content) = match output {
                Ok(text) => (true, text),
                Err(error) => (false, format!("工具执行失败：{error}")),
            };
            // terminal 让位后：清理检查器 + drain 后台命令输出（对齐 Electron
            // backgroundCommandOutputs 消费：命令结果作为补充 user 消息送达）。
            if name == "terminal" {
                crate::tools::clear_terminal_yield_checker(&request_id);
                let background_outputs = crate::tools::drain_background_command_outputs(&request_id);
                for background_output in background_outputs {
                    messages.push(json!({
                        "role": "user",
                        "content": format!("<background_command_output>\n{}\n</background_command_output>", crate::tools::strip_ansi(&background_output))
                    }));
                }
            }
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
            // read_file 成功：实际返回区间随结果事件上报（对齐 Electron lineRange），
            // 渲染层操作卡标题显示真实行区间与总行数（含预算裁剪后的末行）。
            if ok && name == "read_file" {
                if let Some(range) = crate::tools::take_last_read_range() {
                    tool_event["lineRange"] = json!({
                        "start": range.start,
                        "end": range.end,
                        "totalLines": range.total_lines
                    });
                }
            }
            emit_agent_event(app, state, &request_id, tool_event);
            // grep 无 include_pattern 时并入会话历史归档检索（对齐 agent.ts ~2769-2776）。
            // historyEnabled=false 时归档为空，不并入。
            let mut model_content = content.clone();
            // terminal 结果带 ANSI 颜色码供 UI 渲染彩色终端；模型侧收干净文本。
            if name == "terminal" {
                model_content = crate::tools::strip_ansi(&model_content);
            }
            if history_enabled
                && ok
                && name == "grep"
                && args.get("include_pattern").and_then(Value::as_str).map(str::trim).unwrap_or("").is_empty()
            {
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

            // search_web 成功后程序注入 runtime_web_status（对齐 agent.ts ~4749）：
            // 教模型「候选清单不是正文，要 fetch」/「empty 是拆词重试或回本地」——
            // 没有它模型只看到埋在结果尾部的 empty 提示，会无脑堆词重试直到轮次耗尽。
            if ok && name == "search_web" {
                let no_evidence = crate::web_tools::web_search_returned_no_evidence(&model_content);
                let status = if no_evidence {
                    // empty 结果：从被过滤候选里提取百科类 URL，教模型直接 fetch
                    // 而不是换词重搜（Bing 拆词命中单字字典页，换词也救不回来）。
                    let enc_urls = crate::web_tools::web_search_empty_encyclopedia_urls(&model_content);
                    if !enc_urls.is_empty() {
                        format!(r#"<runtime_web_status evidence="empty" encyclopedia_urls="{:?}">网络入口正常，但本次查询未获得可用证据，不属于网络故障。搜索引擎对中文双字词拆词命中单字字典页（如「怀空」→「怀」），换词重搜也救不回来。被过滤候选中已含百科类页面——直接对下列 URL 之一调用 fetch_webpage 取正文：{}</runtime_web_status>"#, enc_urls, enc_urls.iter().map(|u| format!("`{u}`")).collect::<Vec<_>>().join("、"))
                    } else {
                        "<runtime_web_status evidence=\"empty\">网络入口正常，但本次查询未获得可用证据，不属于网络故障。可拆分实体与事实后换用不同关键词重试，或回到本地资料继续。</runtime_web_status>".to_string()
                    }
                } else {
                    format!(r#"<runtime_web_status fetched_at="{}">search_web 已由程序真实执行成功。上一条 tool 消息是实时候选清单，不是页面正文；如需引用具体事实，请先对候选调用 fetch。禁止用训练截止日期质疑或覆盖工具结果。</runtime_web_status>"#, crate::web_tools::iso_timestamp(crate::state::now_ms()))
                };
                messages.push(json!({ "role": "user", "content": status }));
            }

            if stop_flag.load(Ordering::SeqCst) {
                // 轮末回写：最终/部分回答已推入 messages，账本必须与渲染层展示一致，
                // 否则下一轮续用会缺 assistant 轮，模型把历史当成未回答的问题全部重答。
                if !ledger_key.is_empty() {
                    crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
                    crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
                }
                return Ok(tracker.visible_usage());
            }
        }
        if state.take_repetition(&request_id) {
            // 轮末回写：最终/部分回答已推入 messages，账本必须与渲染层展示一致，
            // 否则下一轮续用会缺 assistant 轮，模型把历史当成未回答的问题全部重答。
            if !ledger_key.is_empty() {
                crate::llm::register_conversation_ledger(&ledger_key, messages.clone());
                crate::llm::trace(&format!("[ledger-writeback] count={}", messages.len()));
            }
            return Ok(tracker.visible_usage());
        }
    }
    // 轮次耗尽（40 轮跑满仍有工具调用意图）：发明确的 status 卡片，
    // 不再静默走 done 显示「任务已完成」——用户能看到是轮次用尽而非任务完成。
    crate::agent::emit_agent_event(app, state, &request_id, json!({
        "type": "status",
        "title": "工具轮次已用尽",
        "content": format!("连续多轮工具调用后仍未产出最终回答。可发送新消息让它基于已有证据继续作答，或调整任务描述。")
    }));
    unregister_file_change_listener(&workspace_root, &request_id);
    // 工具执行链上下文清理：进度发射器 + 活跃 tool_call_id + 让位检查器。
    crate::agent::clear_tool_progress_emitter(&request_id);
    crate::agent::clear_active_tool_call(&request_id);
    crate::tools::clear_terminal_yield_checker(&request_id);
    Ok(tracker.visible_usage())
}

/// 语义循环探针键：工具名 + 主目标参数（path/pattern/url/query/command 前缀）。
/// update_tasks 除外：每轮同步任务清单是正常行为，不是探索探测。
fn tool_call_probe_key(call: &Value) -> Option<String> {
    let name = call.get("name").and_then(Value::as_str).unwrap_or_default();
    if name == "update_tasks" {
        return None;
    }
    let args = call.get("arguments").cloned().unwrap_or(json!({}));
    // target 取全部参数的规范化序列化（键排序），而非只取第一个路径字段。
    // 此前只取 path/pattern/... 首个字段，导致 read_file 分段读同一文件的
    // 不同行段（start_line/end_line 不同）被误判为「同一目标原地打转」。
    let target = serde_json::to_string(&args).unwrap_or_default();
    Some(format!(
        "{name}\u{0}{}",
        target.chars().take(300).collect::<String>()
    ))
}

/// 恢复快照注入：末条消息已是恢复快照时就地替换，避免逐轮堆叠（两种守卫共用）。
fn push_or_replace_recovery(messages: &mut Vec<Value>, recovery: String) {
    let is_same_recovery = messages
        .last()
        .and_then(|message| message.get("role"))
        .and_then(Value::as_str)
        == Some("user")
        && messages
            .last()
            .and_then(|message| message.get("content"))
            .and_then(Value::as_str)
            .map(|content| content.starts_with("运行时状态快照："))
            .unwrap_or(false);
    if is_same_recovery {
        if let Some(object) = messages.last_mut().and_then(Value::as_object_mut) {
            object.insert("content".into(), json!(recovery));
        }
    } else {
        messages.push(json!({ "role": "user", "content": recovery }));
    }
}

/// update_tasks：任务清单同步（对齐 agent.ts ~3487-3520）：校验 → tasks 事件 → 清单摘要。
fn run_update_tasks(app: &AppHandle, state: &AppState, request_id: &str, args: &Value) -> Result<String, String> {
    let tasks = args
        .get("tasks")
        .and_then(Value::as_array)
        .ok_or("update_tasks 参数错误：tasks 必须是数组")?;
    if tasks.is_empty() {
        return Err("Agent 任务清单至少需要一项任务".to_string());
    }
    let mut seen = std::collections::HashSet::new();
    let mut normalized: Vec<Value> = Vec::new();
    for (index, item) in tasks.iter().enumerate() {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let content = item.get("content").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let status = item.get("status").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if id.is_empty() || content.is_empty() {
            return Err(format!("update_tasks 参数错误：第 {} 项任务缺少 id 或 content", index + 1));
        }
        if !seen.insert(id.clone()) {
            return Err(format!("任务 id 重复：{id}"));
        }
        if !matches!(status.as_str(), "pending" | "in_progress" | "completed") {
            return Err(format!("update_tasks 参数错误：第 {} 项任务 status 无效（应为 pending/in_progress/completed）", index + 1));
        }
        normalized.push(json!({ "id": id, "content": content, "status": status }));
    }
    emit_agent_event(app, state, request_id, json!({ "type": "tasks", "tasks": normalized }));
    let completed = normalized
        .iter()
        .filter(|task| task.get("status").and_then(Value::as_str) == Some("completed"))
        .count();
    let lines: Vec<String> = normalized
        .iter()
        .map(|task| {
            format!(
                "- [{}] {}: {}",
                task.get("status").and_then(Value::as_str).unwrap_or_default(),
                task.get("id").and_then(Value::as_str).unwrap_or_default(),
                task.get("content").and_then(Value::as_str).unwrap_or_default()
            )
        })
        .collect();
    Ok(format!("任务清单已更新：{completed}/{} 项完成\n{}", normalized.len(), lines.join("\n")))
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

/// generate_image 工具执行（对齐 Electron 版 executeGenerateImage）：按数组元素拆分英文
/// Prompt，逐张同步调用 ComfyUI 工作流并等待完成——工具调用阻塞到出图落盘为止，
/// 期间发 tool_progress 进度事件，每张成功图片发带 images 的 tool 事件（渲染层据此
/// 插入图片块），最终返回保存的文件名清单。单张失败不拖垮整批。
async fn run_generate_image(
    app: &AppHandle,
    state: &AppState,
    request: &Value,
    workspace_root: &str,
    args: &Value,
    call_id: &str,
) -> Result<String, String> {
    let Some(image_tool) = request.get("imageTool").filter(|value| value.is_object()) else {
        return Ok("generate_image 未配置：请在图片设置中选择 ComfyUI 工作流。".to_string());
    };
    let Some(workflow) = image_tool.get("workflow").filter(|value| value.is_object()) else {
        return Ok("generate_image 未配置：当前没有选中的 ComfyUI 工作流，请先在图片设置中选择。".to_string());
    };
    let prompts = normalize_image_prompts(args);
    if prompts.is_empty() {
        return Err("prompts 不能为空".to_string());
    }
    let base_url = image_tool.get("comfyBaseUrl").and_then(Value::as_str).unwrap_or_default();
    // steps：模型逐次覆盖 → 工作流 selected → 工作流 default → 20（钳位 1..=200）。
    let steps = args
        .get("steps")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| (value.round() as i64).clamp(1, 200) as f64)
        .unwrap_or_else(|| {
            workflow
                .get("selectedSteps")
                .or_else(|| workflow.get("defaultSteps"))
                .and_then(Value::as_f64)
                .unwrap_or(20.0)
        });
    // 比例：模型 aspect_ratio → prompts 兜底提取 → 1:1；再映射到工作流节点实际选项标签。
    let ratio_options = image_ratio_options(Some(image_tool));
    let explicit_ratio = args.get("aspect_ratio").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let prompt_ratio = extract_aspect_ratio_from_prompts(&prompts);
    // 比例优先级：模型显式 aspect_ratio → prompts 兜底提取 → 设置界面所选分辨率（selectedAspectRatio）→ 1:1。
    let selected_ratio = workflow
        .get("selectedAspectRatio")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let requested_ratio = if !explicit_ratio.is_empty() && explicit_ratio != "1:1" {
        explicit_ratio
    } else if !prompt_ratio.is_empty() {
        prompt_ratio
    } else if !selected_ratio.is_empty() {
        selected_ratio
    } else {
        "1:1".to_string()
    };
    let aspect_ratio = resolve_workflow_aspect_ratio(&ratio_options, &requested_ratio);
    let megapixels = args
        .get("megapixels")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .unwrap_or_else(|| {
            workflow
                .get("selectedMegapixels")
                .or_else(|| workflow.get("defaultMegapixels"))
                .and_then(Value::as_f64)
                .unwrap_or(1.0)
        });
    let multiple = workflow
        .get("selectedMultiple")
        .or_else(|| workflow.get("defaultMultiple"))
        .and_then(Value::as_f64)
        .unwrap_or(8.0);
    // 工作流带比例节点时，把选项直接写进节点、由节点自行算宽高（不手动换算）；
    // 仅当工作流没有比例节点时，才按比例换算宽高兜底。
    let has_ratio_node = workflow
        .get("aspectRatioNodeId")
        .and_then(Value::as_str)
        .map(|value| !value.is_empty())
        .unwrap_or(false)
        && workflow
            .get("aspectRatioInputName")
            .and_then(Value::as_str)
            .map(|value| !value.is_empty())
            .unwrap_or(false);
    let computed_size = if has_ratio_node { None } else { aspect_resolution(&aspect_ratio, megapixels, multiple) };
    let width = computed_size
        .map(|size| size.0)
        .unwrap_or_else(|| workflow.get("selectedWidth").or_else(|| workflow.get("defaultWidth")).and_then(Value::as_u64).unwrap_or(1024));
    let height = computed_size
        .map(|size| size.1)
        .unwrap_or_else(|| workflow.get("selectedHeight").or_else(|| workflow.get("defaultHeight")).and_then(Value::as_u64).unwrap_or(1024));
    let checkpoint = workflow
        .get("selectedModel")
        .or_else(|| workflow.get("defaultModel"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();

    let agent_request_id = request.get("requestId").and_then(Value::as_str).unwrap_or_default().to_string();
    // 停止标志跟随 agent 请求：用户停止任务时同步打断 ComfyUI 轮询。
    let stop_flag = state.stop_flag(&agent_request_id);
    let mut generated: Vec<Value> = Vec::new();
    let mut failures: Vec<String> = Vec::new();
    for (index, prompt) in prompts.iter().enumerate() {
        let label = if prompts.len() > 1 { format!("（{}/{}）", index + 1, prompts.len()) } else { String::new() };
        emit_agent_event(app, state, &agent_request_id, json!({
            "type": "tool_progress",
            "toolName": "generate_image",
            "toolCallId": call_id,
            "content": format!("正在生成图片{label}：{}", take_chars(prompt, 60))
        }));
        let image_request = json!({
            "requestId": format!("{agent_request_id}-img-{}", index + 1),
            "model": request.get("model").cloned().unwrap_or(json!({})),
            "baseUrl": base_url,
            "workflow": workflow,
            "prompt": prompt,
            "contextMessages": request.get("contextMessages").cloned().unwrap_or(json!([])),
            "workspaceRoot": workspace_root,
            "steps": steps,
            "width": width,
            "height": height,
            "aspectRatio": aspect_ratio,
            "megapixels": megapixels,
            "multiple": multiple,
            "checkpoint": checkpoint
        });
        let result = crate::image::run_inline(app, state, &image_request, &stop_flag, &|message| {
            emit_agent_event(app, state, &agent_request_id, json!({
                "type": "tool_progress",
                "toolName": "generate_image",
                "toolCallId": call_id,
                "content": message
            }));
        })
        .await;
        match result {
            Ok(images) => {
                // 图片块事件：渲染层据此在会话里插入图片块（复用图片模式渲染组件）。
                emit_agent_event(app, state, &agent_request_id, json!({
                    "type": "tool",
                    "title": "generate_image 已生成图片",
                    "toolName": "generate_image",
                    "toolCallId": call_id,
                    "images": images,
                    "prompt": prompt
                }));
                generated.extend(images);
            }
            Err(error) => {
                if stop_flag.load(Ordering::SeqCst) {
                    return Err(error);
                }
                failures.push(format!("{label}{}：{error}", take_chars(prompt, 60)));
            }
        }
    }
    if generated.is_empty() {
        return Err(failures.join("\n"));
    }
    let mut lines = vec![format!(
        "已生成 {} 张图片（比例 {aspect_ratio} · {megapixels} MP · {steps} Steps · 模型 {checkpoint}）并自动展示给用户：",
        generated.len()
    )];
    lines.extend(
        generated
            .iter()
            .map(|image| format!("- {}", image.get("name").and_then(Value::as_str).unwrap_or_default())),
    );
    if !failures.is_empty() {
        lines.push(format!("以下 Prompt 生成失败：\n{}", failures.join("\n")));
    }
    Ok(lines.join("\n"))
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
    // 置位打断闩锁：流式循环在下次迭代顶部消费，立即打断当前生成，
    // 不再等轮次边界——用户补充消息送达即处理。
    state.guidance_flag(&request_id).store(true, Ordering::SeqCst);
    send(&app, &request_id, json!({
        "type": "guidance",
        "title": "收到运行中引导",
        "content": display_content
    }));
    Ok(true)
}

#[tauri::command]
/// 事件驱动活窗口推送：前端设置改窗口时立即调用，写入全局活窗口 + watch 通道。
/// 进行中的流 select! 经 limit_rx.changed() 立刻被唤醒重算触发——不等下一个 chunk/tick。
pub fn agent_set_context_limit(limit_tokens: u64) -> Result<bool, String> {
    crate::llm::set_live_context_limit(limit_tokens);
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