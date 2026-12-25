// 工作区与文件操作：目录树、编码感知读写、ripgrep 检索、增删改移。
// 行为对齐 Electron 版 files.ts / workspace-search-core.ts / workspace-text.ts。
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use notify::Watcher as _;

use crate::state::{emit_event, now_ms, AppState};

// —— 工作区监听：notify 事件 → 250ms 防抖批处理 → workspace:changed ——
// 对齐 Electron 版 watchWorkspace + WorkspaceChangeTracker。

type WatchEvent = notify::Result<notify::Event>;

static WATCHERS: OnceLock<Mutex<HashMap<String, notify::RecommendedWatcher>>> = OnceLock::new();
/// 预期变更表：路径（小写规范化）→ (kind, source, 过期时间戳)。
/// files_write / tools write_file 写入前登记，3 秒窗口内的监听事件归因为 user/agent。
static EXPECTED_CHANGES: OnceLock<Mutex<HashMap<String, (String, String, u128)>>> = OnceLock::new();

fn normalized_key(path: &Path) -> String {
    path.to_string_lossy().to_lowercase()
}

/// 登记一次预期变更（写入前调用）。
pub fn note_workspace_change(path: &Path, kind: &str, source: &str) {
    let mut expected = EXPECTED_CHANGES.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    expected.insert(normalized_key(path), (kind.to_string(), source.to_string(), now_ms() + 3000));
}

fn ignored_watch_path(path: &Path) -> bool {
    path.components().any(|component| {
        matches!(
            component.as_os_str().to_string_lossy().as_ref(),
            "node_modules" | ".git" | "target" | "dist" | "__pycache__"
        )
    })
}

/// 把一个 notify 事件拆成 (绝对路径, kind) 并归因 source。
fn collect_event(
    event: &notify::Event,
    pending: &mut Vec<(String, String)>,
    sources: &mut HashSet<String>,
) {
    if matches!(event.kind, notify::EventKind::Access(_) | notify::EventKind::Other) {
        return;
    }
    let now = now_ms();
    let mut expected = EXPECTED_CHANGES.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap();
    expected.retain(|_, entry| entry.2 > now);
    for path in &event.paths {
        if ignored_watch_path(path) {
            continue;
        }
        let absolute = path.to_string_lossy().to_string();
        let (kind, source) = match expected.get(&normalized_key(path)) {
            Some((kind, source, _)) => (kind.clone(), source.clone()),
            None => {
                let kind = if matches!(
                    event.kind,
                    notify::EventKind::Create(_) | notify::EventKind::Remove(_)
                ) || matches!(event.kind, notify::EventKind::Modify(notify::event::ModifyKind::Name(_)))
                {
                    "structure"
                } else {
                    "content"
                };
                (kind.to_string(), "external".to_string())
            }
        };
        pending.push((absolute, kind));
        sources.insert(source);
    }
}

fn spawn_watch_batch_thread(app: tauri::AppHandle, root: String, rx: std::sync::mpsc::Receiver<WatchEvent>) {
    std::thread::spawn(move || {
        let mut pending: Vec<(String, String)> = Vec::new();
        let mut sources: HashSet<String> = HashSet::new();
        loop {
            let event = match rx.recv_timeout(std::time::Duration::from_millis(250)) {
                Ok(event) => Some(event),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => None,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            };
            match event {
                Some(Ok(event)) => collect_event(&event, &mut pending, &mut sources),
                Some(Err(_)) => {}
                None => {
                    if pending.is_empty() {
                        continue;
                    }
                    let kind = if pending.iter().any(|(_, item)| item == "structure") { "structure" } else { "content" };
                    let source = if sources.len() == 1 {
                        sources.iter().next().cloned().unwrap_or_else(|| "external".to_string())
                    } else {
                        "mixed".to_string()
                    };
                    emit_event(
                        &app,
                        "workspace:changed",
                        json!({
                            "root": root,
                            "kind": kind,
                            "paths": pending.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>(),
                            "source": source
                        }),
                    );
                    pending.clear();
                    sources.clear();
                }
            }
        }
    });
}

/// 与 Electron 版 buildFileTree 等价的目录树构建：目录在前、名称排序，
/// 跳过 node_modules/.git/dist/out/release 等噪声目录。
fn ignored_directory(name: &str) -> bool {
    matches!(
        name,
        "node_modules" | ".git" | "dist" | "out" | "release" | ".cache" | "target" | "__pycache__"
    )
}

pub fn build_tree(root: &Path) -> Vec<Value> {
    // 对齐 Electron 版 path.resolve(root)：相对根先解析为绝对路径。
    let root_owned = if root.is_absolute() {
        root.to_path_buf()
    } else {
        std::env::current_dir().map(|dir| dir.join(root)).unwrap_or_else(|_| root.to_path_buf())
    };
    let root = root_owned.as_path();
    let mut nodes: Vec<Value> = Vec::new();
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(_) => return nodes,
    };
    let mut children: Vec<(String, bool, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if ignored_directory(&name) {
            continue;
        }
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        children.push((name, is_dir, entry.path()));
    }
    children.sort_by(|left, right| {
        // 目录优先，其次按名称（与 Electron 版排序一致）。
        right.1.cmp(&left.1).then_with(|| left.0.to_lowercase().cmp(&right.0.to_lowercase()))
    });
    for (name, is_dir, path) in children {
        // 对齐 Electron 版 buildFileTree：节点 path 为绝对路径（path.join 语义）。
        let mut node = json!({
            "name": name,
            "path": path.to_string_lossy(),
            "kind": if is_dir { "directory" } else { "file" }
        });
        if is_dir {
            if let Some(children) = build_tree_children(&path) {
                node["children"] = Value::Array(children);
            }
        }
        nodes.push(node);
    }
    nodes
}

fn build_tree_children(root: &Path) -> Option<Vec<Value>> {
    let mut nodes: Vec<Value> = Vec::new();
    let entries = fs::read_dir(root).ok()?;
    let mut children: Vec<(String, bool, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if ignored_directory(&name) {
            continue;
        }
        let is_dir = entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false);
        children.push((name, is_dir, entry.path()));
    }
    children.sort_by(|left, right| {
        right.1.cmp(&left.1).then_with(|| left.0.to_lowercase().cmp(&right.0.to_lowercase()))
    });
    for (name, is_dir, path) in children {
        let mut node = json!({
            "name": name,
            "path": path.to_string_lossy(),
            "kind": if is_dir { "directory" } else { "file" }
        });
        if is_dir {
            if let Some(grandchildren) = build_tree_children(&path) {
                node["children"] = Value::Array(grandchildren);
            }
        }
        nodes.push(node);
    }
    Some(nodes)
}

fn resolve_workspace_path(root: &str, file_path: &str) -> Result<PathBuf, String> {
    let root_path = Path::new(root);
    if !root_path.is_absolute() {
        return Err("工作区根目录必须是绝对路径".into());
    }
    let candidate = if Path::new(file_path).is_absolute() {
        PathBuf::from(file_path)
    } else {
        root_path.join(file_path)
    };
    // 防穿越：规范化后必须仍位于工作区内。
    let canonical_root = fs::canonicalize(root_path).map_err(|error| error.to_string())?;
    let canonical = fs::canonicalize(&candidate).unwrap_or(candidate.clone());
    if !canonical.starts_with(&canonical_root) && canonical != candidate {
        return Err(format!("路径越出工作区：{file_path}"));
    }
    Ok(candidate)
}

/// 供 tools.rs 复用的公开包装。
pub fn decode_text_public(bytes: &[u8]) -> (String, &'static str) {
    decode_text(bytes, None)
}

/// 供 tools.rs 复用：按编码写文本（None 即 UTF-8）。
pub fn encode_text_public(content: &str, encoding: Option<&str>) -> Vec<u8> {
    encode_text(content, encoding)
}

/// 编码检测与解码：对齐 Electron 版 workspace-text.ts。
fn decode_text(bytes: &[u8], requested: Option<&str>) -> (String, &'static str) {
    // BOM 检测。
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let text = String::from_utf8_lossy(&bytes[3..]).to_string();
        return (text, "utf8bom");
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return (String::from_utf16_lossy(&units), "utf16le");
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return (String::from_utf16_lossy(&units), "utf16be");
    }
    // 显式指定编码。
    if let Some(encoding) = requested {
        match encoding {
            "gbk" | "gb18030" => {
                let (text, _, _) = encoding_rs::GBK.decode(bytes);
                return (text.into_owned(), if encoding == "gbk" { "gbk" } else { "gb18030" });
            }
            "big5" => {
                let (text, _, _) = encoding_rs::BIG5.decode(bytes);
                return (text.into_owned(), "big5");
            }
            "utf16le" | "utf16be" => {
                let units: Vec<u16> = if encoding == "utf16le" {
                    bytes.chunks_exact(2).map(|pair| u16::from_le_bytes([pair[0], pair[1]])).collect()
                } else {
                    bytes.chunks_exact(2).map(|pair| u16::from_be_bytes([pair[0], pair[1]])).collect()
                };
                return (String::from_utf16_lossy(&units), if encoding == "utf16le" { "utf16le" } else { "utf16be" });
            }
            _ => {}
        }
    }
    // 默认 UTF-8；含大量 NUL 或非法序列时回退 GBK（中文 Windows 常见）。
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_string(), "utf8"),
        Err(_) => {
            let nul_count = bytes.iter().filter(|byte| **byte == 0).count();
            if nul_count > bytes.len() / 4 {
                let units: Vec<u16> = bytes
                    .chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect();
                (String::from_utf16_lossy(&units), "utf16le")
            } else {
                let (text, _, _) = encoding_rs::GBK.decode(bytes);
                (text.into_owned(), "gbk")
            }
        }
    }
}

fn encode_text(content: &str, encoding: Option<&str>) -> Vec<u8> {
    match encoding {
        Some("utf8bom") => {
            let mut bytes = vec![0xEF, 0xBB, 0xBF];
            bytes.extend_from_slice(content.as_bytes());
            bytes
        }
        Some("gbk") | Some("gb18030") => {
            let (cow, _, _) = encoding_rs::GBK.encode(content);
            cow.into_owned()
        }
        Some("big5") => {
            let (cow, _, _) = encoding_rs::BIG5.encode(content);
            cow.into_owned()
        }
        Some("utf16le") => content
            .encode_utf16()
            .flat_map(|unit| unit.to_le_bytes())
            .collect(),
        Some("utf16be") => content
            .encode_utf16()
            .flat_map(|unit| unit.to_be_bytes())
            .collect(),
        _ => content.as_bytes().to_vec(),
    }
}

#[tauri::command]
pub fn files_read(state: tauri::State<AppState>, root: String, file_path: String) -> Result<String, String> {
    // 对齐 Electron 版 readTextFile：只返回解码后的文本内容。
    let value = files_read_detailed(state, root, file_path, None)?;
    Ok(value
        .get("content")
        .and_then(|item| item.as_str())
        .unwrap_or_default()
        .to_string())
}

#[tauri::command]
pub fn files_read_detailed(
    state: tauri::State<AppState>,
    root: String,
    file_path: String,
    encoding: Option<String>,
) -> Result<Value, String> {
    let _ = &state;
    let path = resolve_workspace_path(&root, &file_path)?;
    let bytes = fs::read(&path).map_err(|error| format!("读取失败（{}）：{error}", path.display()))?;
    let (content, detected) = decode_text(&bytes, encoding.as_deref());
    Ok(json!({ "content": content, "encoding": detected }))
}

#[tauri::command]
pub fn files_write(
    state: tauri::State<AppState>,
    root: String,
    file_path: String,
    content: String,
    metadata: Option<Value>,
) -> Result<bool, String> {
    let _ = &state;
    let path = resolve_workspace_path(&root, &file_path)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    // 写入前登记预期变更：监听事件归因为 user/agent 而非 external。
    let source = metadata
        .as_ref()
        .and_then(|value| value.get("source"))
        .and_then(Value::as_str)
        .unwrap_or("agent");
    note_workspace_change(&path, "content", if source == "user" { "user" } else { "agent" });
    let encoding = metadata
        .as_ref()
        .and_then(|value| value.get("encoding"))
        .and_then(|value| value.as_str())
        .map(str::to_string);
    // 未指定编码时探测现有文件编码（对齐 Electron 版 writeTextFile：GBK 文件不被写成 UTF-8）。
    let encoding = match encoding {
        Some(encoding) => Some(encoding),
        None => fs::read(&path).ok().map(|bytes| decode_text(&bytes, None).1.to_string()),
    };
    fs::write(&path, encode_text(&content, encoding.as_deref())).map_err(|error| error.to_string())?;
    // 对齐 Electron 版 markUserFileEditSaved：用户保存后解除 agent 的冲突锁。
    if source == "user" {
        if let Some(revision) = metadata
            .as_ref()
            .and_then(|value| value.get("revision"))
            .and_then(Value::as_u64)
            .filter(|revision| *revision >= 1)
        {
            crate::agent::mark_user_file_edit_saved(&root, &file_path, revision);
        }
    }
    Ok(true)
}

/// 定位 ripgrep 可执行文件：优先随包 sidecar，其次 PATH。
fn ripgrep_path() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        let candidate = exe.parent()?.join("rg.exe");
        if candidate.exists() {
            return Some(candidate);
        }
    }
    // 开发期回退：Electron 项目 node_modules 里的 rg。
    let dev_candidate = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../node_modules/@vscode/ripgrep/bin/rg.exe");
    if dev_candidate.exists() {
        return Some(dev_candidate);
    }
    // 平台包子目录回退（@vscode/ripgrep-win32-x64 等）。
    let node_modules = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../node_modules");
    if let Ok(entries) = std::fs::read_dir(&node_modules) {
        for entry in entries.filter_map(|entry| entry.ok()) {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("@vscode") || name.contains("ripgrep") {
                let candidate = node_modules
                    .join(&name)
                    .join("bin")
                    .join(if cfg!(windows) { "rg.exe" } else { "rg" });
                if candidate.exists() {
                    return Some(candidate);
                }
            }
            // @vscode/ripgrep-win32-x64 这种在 @vscode scope 下。
            if name == "@vscode" {
                let scope = node_modules.join("@vscode");
                if let Ok(scope_entries) = std::fs::read_dir(&scope) {
                    for scope_entry in scope_entries.filter_map(|entry| entry.ok()) {
                        let scope_name = scope_entry.file_name().to_string_lossy().to_string();
                        if scope_name.contains("ripgrep") {
                            let candidate = scope
                                .join(&scope_name)
                                .join("bin")
                                .join(if cfg!(windows) { "rg.exe" } else { "rg" });
                            if candidate.exists() {
                                return Some(candidate);
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

/// 工作区内容检索：优先 ripgrep --json，缺失时退化为内置扫描。
#[tauri::command]
pub async fn files_search(root: String, query: String, regex: Option<bool>) -> Result<Vec<Value>, String> {
    files_search_scoped(&root, &query, regex, None, 0).await
}

/// 带作用域与上下文的检索（对齐 Electron 版 searchWorkspaceDetailed 的核心参数）：
/// include_pattern 限定文件/目录，context_lines 为每条命中上下各返回的行数。
pub async fn files_search_scoped(
    root: &str,
    query: &str,
    regex: Option<bool>,
    include_pattern: Option<&str>,
    context_lines: usize,
) -> Result<Vec<Value>, String> {
    let root_path = PathBuf::from(root);
    if !root_path.is_dir() {
        return Err("工作区根目录不存在".into());
    }
    // 默认字面匹配（对齐 Electron 版 grep 默认语义），regex=true 才按正则解析。
    let regex_mode = regex.unwrap_or(false);
    if let Some(rg) = ripgrep_path() {
        if let Ok(results) = search_with_ripgrep(&rg, &root_path, query, regex_mode, include_pattern, context_lines).await {
            return Ok(results);
        }
    }
    Ok(search_fallback(&root_path, query, include_pattern))
}

async fn search_with_ripgrep(
    rg: &Path,
    root: &Path,
    query: &str,
    regex_mode: bool,
    include_pattern: Option<&str>,
    context_lines: usize,
) -> Result<Vec<Value>, String> {
    let mut command = tokio::process::Command::new(rg);
    #[cfg(windows)]
    crate::commands::no_console_window(&mut command);
    command
        .arg("--json")
        .arg("--color=never")
        .arg("--no-config")
        .arg("--max-columns=400");
    if context_lines > 0 {
        // 对齐 Electron 版 grepContextLines：每条命中上下各 N 行。
        command.arg(format!("-C{context_lines}"));
    }
    // 搜索目标（rg 的 path 位置参数）先解析出来，最后统一追加在 pattern 之后
    // ——rg 的位置参数规则是「第一个非选项 = pattern，其余 = path」，所以
    // target 必须排在 pattern 后面，否则 regex 模式下目录被误当 pattern 解析
    // （实测 regex 模式 target 在前 → `regex parse error: invalid hexadecimal digit`）。
    let mut target_args: Vec<std::ffi::OsString> = Vec::new();
    if let Some(pattern) = include_pattern.map(str::trim).filter(|value| !value.is_empty()) {
        // 绝对路径（include_web 分支的网页缓存目录等）：直接作为 rg 搜索目标，
        // 不拼 root。相对路径：目录直接作 rg 路径，文件/通配符走 --glob。
        let direct = Path::new(pattern);
        if direct.is_absolute() {
            if direct.is_dir() || direct.is_file() {
                target_args.push(direct.as_os_str().to_os_string());
            } else {
                command.arg(format!("--glob={pattern}"));
            }
        } else {
            let candidate = root.join(pattern);
            if candidate.is_dir() {
                target_args.push(".".into());
                target_args.push(candidate.into_os_string());
            } else {
                command.arg(format!("--glob={pattern}"));
            }
        }
    }
    // pattern 在前、target 在后。
    if !regex_mode {
        // 字面模式：-F 固定串；a | b / a & b 组合器拆成多次检索后合并。
        let patterns: Vec<String> = if query.contains('|') || query.contains('&') {
            query
                .split(if query.contains('|') { '|' } else { '&' })
                .map(|part| part.trim().to_string())
                .filter(|part| !part.is_empty())
                .collect()
        } else {
            vec![query.to_string()]
        };
        command.arg("-F");
        for pattern in &patterns {
            command.arg("-e").arg(pattern);
        }
    } else {
        command.arg("-e").arg(query);
    }
    // 追加搜索目标；没有任何显式 target 时兜底搜 "."。
    if target_args.is_empty() {
        command.arg(".");
    } else {
        for target in &target_args {
            command.arg(target);
        }
    }
    let output = command
        .current_dir(root)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|error| error.to_string())?;
    // 退出码 0=有命中，1=无命中，其余为错误。
    if !matches!(output.status.code(), Some(0) | Some(1)) {
        return Err(format!("ripgrep 执行失败（退出码 {}）", output.status.code().unwrap_or(-1)));
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut results: Vec<Value> = Vec::new();
    // -C 上下文：rg 会额外发 context 事件，按文件缓存后并入下一条 match 的 preview。
    let mut pending_context: Option<(String, Vec<String>)> = None;
    for line in stdout.lines() {
        let event: Value = match serde_json::from_str(line) {
            Ok(event) => event,
            Err(_) => continue,
        };
        let event_type = event.get("type").and_then(|value| value.as_str()).unwrap_or_default();
        if event_type == "context" || event_type == "begin" || event_type == "end" {
            if event_type == "context" {
                let raw_path = event
                    .pointer("/data/path/text")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default();
                let line_text = event
                    .pointer("/data/lines/text")
                    .and_then(|value| value.as_str())
                    .unwrap_or_default()
                    .trim_end()
                    .to_string();
                match &mut pending_context {
                    Some((cached, lines)) if cached == raw_path => lines.push(line_text),
                    _ => pending_context = Some((raw_path.to_string(), vec![line_text])),
                }
            }
            continue;
        }
        if event_type != "match" {
            continue;
        }
        // 对齐 Electron 版：rg 输出相对 cwd(root) 的路径，解析为绝对路径。
        let raw_path = event
            .pointer("/data/path/text")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let path = if Path::new(raw_path).is_absolute() {
            PathBuf::from(raw_path)
        } else {
            root.join(raw_path)
        };
        let line_number = event
            .pointer("/data/line_number")
            .and_then(|value| value.as_u64())
            .unwrap_or(0);
        let line_text = event
            .pointer("/data/lines/text")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .trim_end()
            .to_string();
        let matches: Vec<Value> = event
            .pointer("/data/submatches")
            .and_then(|value| value.as_array())
            .map(|submatches| {
                submatches
                    .iter()
                    .filter_map(|submatch| {
                        submatch
                            .get("match")
                            .and_then(|value| value.as_str())
                            .map(|text| json!(text))
                    })
                    .collect()
            })
            .unwrap_or_default();
        // 上下文行并入 preview：同文件的前置 context 行 + 命中行 + 后置 context 行。
        let preview = match pending_context.take() {
            Some((cached, lines)) if cached == raw_path => {
                let mut parts: Vec<String> = lines;
                parts.push(line_text.clone());
                parts.join("\n")
            }
            _ => line_text.clone(),
        };
        results.push(json!({
            "path": path.to_string_lossy(),
            "line": line_number,
            "preview": preview.chars().take(1200).collect::<String>(),
            "matches": matches
        }));
    }
    Ok(results)
}

/// ripgrep 缺失时的兜底：内置目录遍历 + 逐行子串匹配（上限 2500 个文件）。
fn search_fallback(root: &Path, query: &str, include_pattern: Option<&str>) -> Vec<Value> {
    let needle = query.to_lowercase();
    let mut results: Vec<Value> = Vec::new();
    // include_pattern：目录则收窄遍历根，文件/通配符则按名称后缀过滤。
    let name_filter: Option<String> = include_pattern
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .and_then(|pattern| {
            let candidate = root.join(pattern);
            if candidate.is_dir() { None } else { Some(pattern.rsplit(['/', '\\']).next().unwrap_or(pattern).to_lowercase()) }
        });
    let walk_root = match include_pattern.map(str::trim).filter(|value| !value.is_empty()) {
        Some(pattern) if root.join(pattern).is_dir() => root.join(pattern),
        _ => root.to_path_buf(),
    };
    let walker = walkdir::WalkDir::new(&walk_root)
        .max_depth(12)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || ![
                    ".git", "node_modules", "out", "release", "dist", "build", ".next", ".cache", ".idea",
                    "target", "gen"
                ]
                .contains(&entry.file_name().to_string_lossy().as_ref())
        });
    let mut scanned = 0usize;
    for entry in walker.filter_map(|entry| entry.ok()) {
        if !entry.file_type().is_file() || scanned >= 2500 {
            continue;
        }
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.len() > 8 * 1024 * 1024 {
            continue;
        }
        if let Some(filter) = &name_filter {
            if !entry.file_name().to_string_lossy().to_lowercase().contains(filter) {
                continue;
            }
        }
        scanned += 1;
        let bytes = match fs::read(entry.path()) {
            Ok(bytes) => bytes,
            Err(_) => continue,
        };
        let (text, _) = decode_text(&bytes, None);
        // 对齐 Electron 版：返回绝对路径。
        let absolute = entry.path().to_string_lossy().to_string();
        for (index, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                results.push(json!({
                    "path": absolute,
                    "line": index + 1,
                    "preview": line.trim_end().chars().take(400).collect::<String>()
                }));
                if results.len() >= 500 {
                    return results;
                }
            }
        }
    }
    results
}

#[tauri::command]
pub fn files_rename(root: String, file_path: String, next_name: String) -> Result<String, String> {
    let path = resolve_workspace_path(&root, &file_path)?;
    let parent = path.parent().ok_or("文件缺少父目录")?;
    let target = parent.join(&next_name);
    fs::rename(&path, &target).map_err(|error| error.to_string())?;
    // 对齐 Electron 版 renameWorkspaceEntry：返回绝对路径。
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub fn files_delete(root: String, file_path: String) -> Result<bool, String> {
    let path = resolve_workspace_path(&root, &file_path)?;
    if fs::metadata(&path).map(|metadata| metadata.is_dir()).unwrap_or(false) {
        fs::remove_dir_all(&path).map_err(|error| error.to_string())?;
    } else {
        fs::remove_file(&path).map_err(|error| error.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
pub fn files_create(root: String, parent_path: String, name: String, kind: String) -> Result<String, String> {
    let parent = if parent_path.is_empty() || parent_path == "." {
        PathBuf::from(&root)
    } else {
        resolve_workspace_path(&root, &parent_path)?
    };
    let target = parent.join(&name);
    if kind == "directory" {
        fs::create_dir_all(&target).map_err(|error| error.to_string())?;
    } else {
        if let Some(existing_parent) = target.parent() {
            fs::create_dir_all(existing_parent).map_err(|error| error.to_string())?;
        }
        fs::write(&target, b"").map_err(|error| error.to_string())?;
    }
    // 对齐 Electron 版 createWorkspaceEntry：返回绝对路径。
    Ok(target.to_string_lossy().to_string())
}

fn copy_tree(source: &Path, target: &Path) -> Result<(), String> {
    if source.is_dir() {
        fs::create_dir_all(target).map_err(|error| error.to_string())?;
        for entry in fs::read_dir(source).map_err(|error| error.to_string())?.flatten() {
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        fs::copy(source, target).map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn transfer_to_directory(
    source_root: &str,
    source_path: &str,
    target_root: &str,
    target_directory: &str,
    overwrite: bool,
    move_: bool,
) -> Result<String, String> {
    let source = resolve_workspace_path(source_root, source_path)?;
    let target_dir = if target_directory.is_empty() || target_directory == "." {
        PathBuf::from(target_root)
    } else {
        resolve_workspace_path(target_root, target_directory)?
    };
    let name = source
        .file_name()
        .ok_or("源路径缺少文件名")?
        .to_string_lossy()
        .to_string();
    let target = target_dir.join(&name);
    if target.exists() && !overwrite {
        return Err(format!("目标已存在：{name}"));
    }
    if move_ {
        fs::rename(&source, &target).or_else(|_| {
            copy_tree(&source, &target)?;
            remove_source(&source)
        })?;
    } else {
        copy_tree(&source, &target)?;
    }
    // 对齐 Electron 版 copy/moveWorkspaceEntryToDirectory：返回绝对路径。
    Ok(target.to_string_lossy().to_string())
}

fn remove_source(path: &Path) -> Result<(), String> {
    if path.is_dir() {
        fs::remove_dir_all(path).map_err(|error| error.to_string())
    } else {
        fs::remove_file(path).map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub fn files_copy_to_directory(
    source_root: String,
    source_path: String,
    target_root: String,
    target_directory: String,
    overwrite: bool,
) -> Result<String, String> {
    transfer_to_directory(&source_root, &source_path, &target_root, &target_directory, overwrite, false)
}

#[tauri::command]
pub fn files_move_to_directory(
    source_root: String,
    source_path: String,
    target_root: String,
    target_directory: String,
    overwrite: bool,
) -> Result<String, String> {
    transfer_to_directory(&source_root, &source_path, &target_root, &target_directory, overwrite, true)
}

#[tauri::command]
pub fn files_duplicate(root: String, file_path: String) -> Result<String, String> {
    let path = resolve_workspace_path(&root, &file_path)?;
    let parent = path.parent().ok_or("文件缺少父目录")?;
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_default();
    let extension = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    let mut candidate = parent.join(format!("{stem} 副本{extension}"));
    let mut counter = 2;
    while candidate.exists() {
        candidate = parent.join(format!("{stem} 副本 {counter}{extension}"));
        counter += 1;
    }
    copy_tree(&path, &candidate)?;
    // 对齐 Electron 版 duplicateWorkspaceEntry：返回绝对路径。
    Ok(candidate.to_string_lossy().to_string())
}

#[tauri::command]
pub fn files_reveal(file_path: String) -> Result<bool, String> {
    let path = PathBuf::from(&file_path);
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(true)
}

#[tauri::command]
pub fn files_open_external(file_path: String) -> Result<bool, String> {
    let path = PathBuf::from(&file_path);
    #[cfg(windows)]
    {
        let mut launcher = std::process::Command::new("cmd");
        crate::commands::no_console_window_std(&mut launcher);
        launcher
            .arg("/C")
            .arg(format!("\"{}\"", path.display()))
            .spawn()
            .map_err(|error| error.to_string())?;
    }
    Ok(true)
}

/// 工作区 IPC：打开目录对话框、构树、重命名根、监听。
#[tauri::command]
pub async fn workspace_open(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("打开工作区")
        .pick_folder(move |selected| {
            let _ = sender.send(selected);
        });
    match receiver.await.map_err(|error| error.to_string())? {
        Some(folder) => {
            let root = folder
                .as_path()
                .ok_or("无效路径")?
                .to_string_lossy()
                .to_string();
            Ok(Some(json!({ "root": root, "tree": build_tree(Path::new(&root)) })))
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub fn workspace_tree(root: String) -> Result<Vec<Value>, String> {
    Ok(build_tree(Path::new(&root)))
}

#[tauri::command]
pub fn workspace_rename(root: String, next_name: String) -> Result<Value, String> {
    let root_path = PathBuf::from(&root);
    let parent = root_path.parent().ok_or("工作区缺少父目录")?;
    let target = parent.join(&next_name);
    fs::rename(&root_path, &target).map_err(|error| error.to_string())?;
    Ok(json!({
        "root": target.display().to_string(),
        "tree": build_tree(&target)
    }))
}

#[tauri::command]
pub fn workspace_watch(app: tauri::AppHandle, state: tauri::State<AppState>, root: String) -> Result<bool, String> {
    let _ = &state;
    let watchers = WATCHERS.get_or_init(|| Mutex::new(HashMap::new()));
    if watchers.lock().unwrap().contains_key(&root) {
        return Ok(true);
    }
    let root_path = PathBuf::from(&root);
    if !root_path.is_dir() {
        return Err(format!("工作区根目录不存在：{root}"));
    }
    let (tx, rx) = std::sync::mpsc::channel::<WatchEvent>();
    let mut watcher = notify::recommended_watcher(move |result| {
        let _ = tx.send(result);
    })
    .map_err(|error| error.to_string())?;
    watcher
        .watch(&root_path, notify::RecursiveMode::Recursive)
        .map_err(|error| error.to_string())?;
    watchers.lock().unwrap().insert(root.clone(), watcher);
    spawn_watch_batch_thread(app, root, rx);
    Ok(true)
}

#[tauri::command]
pub fn workspace_unwatch(state: tauri::State<AppState>, root: String) -> Result<bool, String> {
    let _ = &state;
    // 取出并丢弃 watcher：其回调持有的 sender 随之 drop，批处理线程自然退出。
    if let Some(watchers) = WATCHERS.get() {
        watchers.lock().unwrap().remove(&root);
    }
    Ok(true)
}