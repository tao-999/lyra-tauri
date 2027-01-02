// chat 与 agent 共用的工具定义与执行层。
// 工具面是 Electron 版的核心子集：read_file / list_directory / find_path / grep /
// terminal / fetch / write_file；generate_image 由调用方（chat/agent）自行处理，
// 因为它需要 imageTool 配置与事件通道。
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::collections::HashMap;
use std::time::Duration;

use serde_json::{json, Value};

/// 工具输出兜底截断上限（对齐 Electron toolResultCharBudget 的默认量级：
/// contextLength 300K × 0.6 ≈ 180K 字符）。此前 60K 导致 read_file 分段读
/// 575 行文件需要 3 次（每次只返回 ~165 行），Electron 版一次能返回 ~480 行。
pub const MAX_TOOL_OUTPUT: usize = 180 * 1024;

fn truncate(text: &str) -> String {
    if text.len() <= MAX_TOOL_OUTPUT {
        return text.to_string();
    }
    let mut end = MAX_TOOL_OUTPUT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…（输出已截断）", &text[..end])
}

fn resolve(root: &str, path: &str) -> Result<PathBuf, String> {
    let candidate = PathBuf::from(path);
    // `~/...` 展开（system prompt 承诺了 `~/...` 写法）：home 相对路径。
    let candidate = if path.starts_with("~/") || path.starts_with("~\\") {
        if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
            PathBuf::from(home).join(path.trim_start_matches("~").trim_start_matches('/').trim_start_matches('\\'))
        } else {
            candidate
        }
    } else {
        candidate
    };
    if candidate.is_absolute() {
        // CWD 不再参与权限逻辑（2026-12-27 用户拍板）：全档放行任意绝对路径
        // （含上面的 ~ 展开）；工作区只是相对路径的默认 base 与信息提示。
        return Ok(candidate);
    }
    Ok(Path::new(root).join(candidate))
}

/// 供 agent.rs write_file 守卫复用的解析（不报错版本）。
pub fn resolve_workspace_path(root: &str, path: &str) -> PathBuf {
    resolve(root, path).unwrap_or_else(|_| PathBuf::from(path))
}

thread_local! {
    /// 当前工具执行链的 requestId（tool_terminal 发 tool_progress 时取）。
    static CURRENT_PROGRESS_REQUEST_ID: std::cell::RefCell<String> = std::cell::RefCell::new(String::new());
}

pub fn set_current_progress_request_id(id: &str) {
    CURRENT_PROGRESS_REQUEST_ID.with(|cell| *cell.borrow_mut() = id.to_string());
}

pub fn current_progress_request_id() -> String {
    CURRENT_PROGRESS_REQUEST_ID.with(|cell| cell.borrow().clone())
}

/// 后台命令输出队列（对齐 Electron backgroundCommandOutputs）：terminal 工具
/// 让位给用户引导后命令继续在后台跑，结束后完整结果入队，主循环下轮消费。
fn background_command_outputs() -> &'static Mutex<HashMap<String, Vec<String>>> {
    static QUEUE: OnceLock<Mutex<HashMap<String, Vec<String>>>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn push_background_command_output(request_id: &str, output: String) {
    background_command_outputs().lock().unwrap().entry(request_id.to_string()).or_default().push(output);
}

pub fn drain_background_command_outputs(request_id: &str) -> Vec<String> {
    background_command_outputs().lock().unwrap().remove(request_id).unwrap_or_default()
}

/// 当前工具执行链的让位检查器（对齐 Electron takeManualGenerationInterrupt）：
/// agent/chat 侧在工具执行前登记，tool_terminal 每 250ms 检查一次——用户补充
/// 消息到达（引导队列非空或打断闩锁置位）时提前返回「命令仍在后台运行」，
/// 主循环先处理引导，命令输出经后台队列送达。
fn terminal_yield_checkers() -> &'static Mutex<HashMap<String, Arc<dyn Fn() -> bool + Send + Sync>>> {
    static CHECKERS: OnceLock<Mutex<HashMap<String, Arc<dyn Fn() -> bool + Send + Sync>>>> = OnceLock::new();
    CHECKERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn set_terminal_yield_checker(request_id: &str, checker: Arc<dyn Fn() -> bool + Send + Sync>) {
    terminal_yield_checkers().lock().unwrap().insert(request_id.to_string(), checker);
}

pub fn clear_terminal_yield_checker(request_id: &str) {
    terminal_yield_checkers().lock().unwrap().remove(request_id);
}

fn take_terminal_yield(request_id: &str) -> bool {
    terminal_yield_checkers()
        .lock()
        .ok()
        .and_then(|checkers| checkers.get(request_id).cloned())
        .map(|checker| checker())
        .unwrap_or(false)
}

fn relative(root: &str, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// 与 Electron 版 workspace-text.ts ignoredNames 对齐的忽略名单（另跳过任意点目录）。
const IGNORED_NAMES: [&str; 9] = [".git", "node_modules", "out", "release", "dist", "build", ".next", ".cache", ".idea"];

fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.') || IGNORED_NAMES.contains(&name)
}

/// 相对 base 的路径（find_path 的 scope 语义）。
fn relative_to(base: &Path, path: &Path) -> String {
    path.strip_prefix(base)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

/// OpenAI tools 数组：按名称过滤，供 chat/agent 按权限模式裁剪。
pub fn tool_definitions(names: &[String], terminal_shell: &str) -> Value {
    let mut tools = Vec::new();
    for name in names {
        let definition = match name.as_str() {
            "read_file" => json!({
                "type": "function",
                "function": {
                    "name": "read_file",
                    "description": "Reads text from a file and returns it with line numbers. path is required and takes a CWD-relative path or an absolute path. You choose freely between reading the whole file and a precise start_line+end_line range; when the result exceeds the budget only the in-budget head is returned together with the resume hint.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": { "type": "string", "description": "工作区相对路径或绝对路径" },
                            "mode": { "type": "string", "enum": ["lines", "outline"], "description": "lines=plain or ranged reading (default); outline=declaration outline with line numbers only, for a one-shot view of a code file" },
                            "start_line": { "type": "integer", "minimum": 1, "description": "First line of the range" },
                            "end_line": { "type": "integer", "minimum": 1, "description": "Last line of the range" },
                            "around_line": { "type": "integer", "minimum": 1, "description": "A line to anchor on; the surrounding context is read automatically once it is provided" },
                            "context_lines": { "type": "integer", "minimum": 1, "description": "How many lines to read above and below around_line; defaults to 50 when omitted" }
                        },
                        "required": ["path"]
                    }
                }
            }),
            "list_directory" => json!({
                "type": "function",
                "function": {
                    "name": "list_directory",
                    "description": "列出工作区目录内容。",
                    "parameters": {
                        "type": "object",
                        "properties": { "path": { "type": "string" } },
                        "required": ["path"]
                    }
                }
            }),
            "find_path" => json!({
                "type": "function",
                "function": {
                    "name": "find_path",
                    "description": "Finds workspace paths by file-name glob without reading file contents. pattern is required, for example \"**/*.ts\", \"src/**/*.md\" or a bare \"*.txt\" (a pattern without a slash matches at any depth). The search never leaves the workspace root: files elsewhere (for example %TEMP% or the Desktop) are invisible unless you pass path pointing at an outside directory you may access. A zero-hit result is a successful search that found nothing inside the workspace, not an error. Use grep instead once you know a content keyword.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "pattern": { "type": "string", "description": "File-name glob; also accepts the alias `glob`" },
                            "path": { "type": "string", "description": "Optional subdirectory to search; defaults to the workspace root" },
                            "limit": { "type": "integer", "minimum": 1, "maximum": 1000, "description": "Maximum number of paths to return; default 200" }
                        },
                        "required": ["pattern"]
                    }
                }
            }),
            "grep" => json!({
                "type": "function",
                "function": {
                    "name": "grep",
                    "description": "Searches text inside the workspace and returns path:line hits with previews. pattern is required; literal matching is the default, set regex=true to parse it as a regular expression.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "pattern": { "type": "string", "description": "Text or regular expression to search for (supports | and & in literal mode)" },
                            "include_pattern": { "type": "string", "description": "Optional CWD-relative file or directory scope; omit it to search all local material, never pass an empty string." },
                            "mode": { "type": "string", "enum": ["content", "files", "count"], "description": "content=full matches with context (default); files=matching file names only (cheapest for locating definitions); count=per-file match counts only (cheapest for judging query size)" },
                            "regex": { "type": "boolean", "description": "When true, pattern is parsed as a regular expression (e.g. function\\s+\\w+, \\bTODO\\b, 2026年1[12]月) and the literal | and & combinators no longer apply; default false matches literal text. A pattern with regex metacharacters ([], (), |, ., *, +, ?) that you intend as a regular expression MUST set regex=true, or it is matched literally and finds nothing." },
                            "offset": { "type": "integer", "minimum": 0, "description": "Skip the first N sorted matches for pagination (default 0). When a result reports more hits than it displayed, continue with the SAME pattern/scope and offset = last displayed position + 1; never repeat an earlier offset or restart from 0." }
                        },
                        "required": ["pattern"]
                    }
                }
            }),
            "terminal" => {
                let desc = match terminal_shell {
                    "cmd" => "Runs one system command. The command runs in Windows cmd.exe via a temporary batch file: write the command directly in cmd syntax. PowerShell is NOT available in this mode: do NOT wrap commands in powershell -Command or pwsh -Command; use cmd built-ins instead (type/findstr/more/rg instead of Get-Content/Select-String). Note: for loop variables must use double percent (%%f not %f) because batch file rules apply. Useful for installing dependencies, building, testing or batch file work. command is required. Set the working directory with the cd parameter instead of writing cd inside command; it defaults to the workspace root. Pass timeout_ms for commands that may run long. To save tokens do not pipe the output to head or tail; use head_lines or tail_lines instead.",
                    "bash" => "Runs one system command. The command runs in bash (WSL2 on Windows): write the command directly in bash syntax. Note: escape dollar signs for bash variables (use \\$T not $T) because the tool layer pre-expands them. Windows tools (node, rg, cargo, python) need .exe suffix (e.g. node.exe, rg.exe). Useful for installing dependencies, building, testing or batch file work. command is required. Set the working directory with the cd parameter instead of writing cd inside command; it defaults to the workspace root. Pass timeout_ms for commands that may run long. To save tokens do not pipe the output to head or tail; use head_lines or tail_lines instead.",
                    _ => "Runs one system command. On Windows the command runs in Windows PowerShell 7 (pwsh.exe): you are already inside a PowerShell 7 console, so write the command directly in PowerShell 7 syntax, exactly as you would type it at a pwsh prompt. Elsewhere by sh -c. Useful for installing dependencies, building, testing or batch file work. command is required. Set the working directory with the cd parameter instead of writing cd inside command; it defaults to the workspace root. Pass timeout_ms for commands that may run long. To save tokens do not pipe the output to head or tail; use head_lines or tail_lines instead.",
                };
                json!({
                    "type": "function",
                    "function": {
                        "name": "terminal",
                        "description": desc,
                        "parameters": {
                            "type": "object",
                            "properties": {
                                "command": { "type": "string", "description": "Command to run" },
                                "cd": { "type": "string", "description": "Working directory, workspace-relative or absolute; defaults to the workspace root" },
                                "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 600000, "description": "Optional timeout in milliseconds; default 120000, at most 600000" },
                                "head_lines": { "type": "integer", "minimum": 0, "maximum": 100000, "description": "Optional: return only the first N output lines to the model" },
                                "tail_lines": { "type": "integer", "minimum": 0, "maximum": 100000, "description": "Optional: return only the last N output lines; when both are set, the head and tail segments are kept with the omitted middle annotated" },
                                "confirm_with_user": { "type": "boolean", "description": "Smart tier: set true when you judge this command needs user confirmation (deleting or overwriting data, or the intent is unclear); omit or false runs directly. Root tier: commands run directly." }
                            },
                            "required": ["command"]
                        }
                    }
                })
            },
            "search_web" => json!({
                "type": "function",
                "function": {
                    "name": "search_web",
                    // 描述必须与本轮任务无关：工具 schema 会被模板渲染到提示词最前部，
                    // 一旦内插本轮域名，整段历史前缀从头分叉。具体限定由尾部任务消息给出。
                    "description": "Searches the public web and returns a ranked candidate list (title, url, snippet) without fetching bodies. Judge relevance from titles and snippets first, then call fetch on the one to three results that really need verification. Do not spread to wikis, forums or unrelated sites just to collect sources. If the current task message restricts the allowed hosts, search only within them. query is required.",
                    "parameters": {
                        "type": "object",
                        "required": ["query"],
                        "properties": {
                            "query": { "type": "string", "description": "Search keywords; including a technical term or a time range helps" },
                            "mode": {
                                "type": "string",
                                "enum": ["auto", "general", "site", "encyclopedia", "community", "news"],
                                "description": "Search intent, default auto; site for one specific host, encyclopedia for reference pages, community for discussions, news for time-sensitive information"
                            },
                            "max_results": { "type": "number", "description": "Number of candidates; default 6, at most 8" }
                        },
                        "additionalProperties": false
                    }
                }
            }),
            "fetch" => json!({
                "type": "function",
                "function": {
                    // Agent 模式下 fetch 只能读取 search_web 返回的候选地址或用户提供的链接，不能凭空猜测 URL。
                    "name": "fetch",
                    "description": "Fetches the live body of a single web page by URL. url is required and must come from an address returned by search_web or from the user message; one page per call, so fetch several sources with several calls and only those that really need verification.",
                    "parameters": {
                        "type": "object",
                        "properties": { "url": { "type": "string", "description": "Full http(s) URL, copied verbatim from the search results or the user message" } },
                        "required": ["url"]
                    }
                }
            }),
            "write_file" => json!({
                "type": "function",
                "function": {
                    "name": "write_file",
                    "description": "Creates a new text file, or overwrites an existing one with content. Both path and content are required. For local changes prefer edit_file and use this tool only when the whole file really should be rewritten. If the target already exists and is non-empty but was not read with read_file during this run, pass overwrite=true to confirm the full replacement.",
                    "parameters": {
                        "type": "object",
                        "properties": {
                            "path": { "type": "string" },
                            "content": { "type": "string", "description": "Full file content; an empty string clears the file" },
                            "overwrite": { "type": "boolean", "description": "Whether to really replace an existing file that was not read during this run; default false" },
                            "confirm_with_user": { "type": "boolean", "description": "Smart tier: set true when you judge this write needs user confirmation (overwriting something important, or the user's intent is unclear); omit or false runs directly. Root tier: this tool is not provided." }
                        },
                        "required": ["path", "content"]
                    }
                }
            }),
            "edit_file" => json!({
                "type": "function",
                "function": {
                    "name": "edit_file",
                    "description": "[Preferred way to change a file] Replaces file content by matching original text, so no line numbers are needed. Pass exactly two top-level parameters: path (the target file) and edits (a required list applied in order and atomically in memory, where one failing item leaves the file untouched). Each edit is {\"old_text\":\"original fragment to replace\",\"new_text\":\"replacement\"}: old_text can be copied straight from read_file output and the tool ignores accidentally copied \"N | \" line prefixes as well as leading-indent differences, so keep it just long enough to be unique - usually the target line plus one line of context above and below. An empty new_text deletes the matched fragment, and an empty old_text appends to the end of the file. Insertion and deletion also go through this tool, so do not look for a separate insert tool.",
                    "parameters": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["path", "edits"],
                        "properties": {
                            "path": { "type": "string", "description": "Required: workspace-relative target file; absolute paths and ~/ are also accepted" },
                            "confirm_with_user": { "type": "boolean", "description": "Smart tier: set true when you judge this edit needs user confirmation (deleting or mass-replacing content, or the user's intent is unclear); omit or false runs directly. Root tier: this tool is not provided." },
                            "edits": {
                                "type": "array",
                                "description": "Required: the edits to apply in order, at least one item",
                                "items": {
                                    "type": "object",
                                    "additionalProperties": false,
                                    "properties": {
                                        "old_text": { "type": "string", "description": "Original fragment to replace; omit or leave empty to append to the end of the file" },
                                        "new_text": { "type": "string", "description": "Replacement text; leave empty to delete old_text" }
                                    }
                                }
                            }
                        }
                    }
                }
            }),
            "update_tasks" => json!({
                "type": "function",
                "function": {
                    "name": "update_tasks",
                    "description": "Creates or updates the visible task list of the current Agent task; you decide entirely on your own whether to keep one, when to update it and how far. Pass the full current list every time, because the program replaces the previous list wholesale, so every item must carry its id, content and status. tasks is required and must not be an empty array.",
                    "parameters": {
                        "type": "object",
                        "required": ["tasks"],
                        "properties": {
                            "tasks": {
                                "type": "array",
                                "description": "Required: the full current task list, which replaces the previous one, with at least one item carrying id, content and status",
                                "items": {
                                    "type": "object",
                                    "required": ["id", "content", "status"],
                                    "properties": {
                                        "id": { "type": "string", "description": "Required: a short stable task identifier that stays the same across updates" },
                                        "content": { "type": "string", "description": "Required: a clear, verifiable task description" },
                                        "status": { "type": "string", "enum": ["pending", "in_progress", "completed"], "description": "Required: pending=not started; in_progress=running now; completed=actually finished and verified" }
                                    }
                                }
                            }
                        }
                    }
                }
            }),
            "diagnostics" => json!({
                "type": "function",
                "function": {
                    "name": "diagnostics",
                    "description": "Returns editor-grade TypeScript/JavaScript errors and warnings from a cached language service, much faster than rerunning the build; call it after a series of edits to verify the result. Pass path to get every error or warning of one file (with line and column); omit path to get a project-wide error and warning count summary. If the language service cannot initialize for this project, fall back to the build or test command instead.",
                    "parameters": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "path": {
                                "type": "string",
                                "description": "Optional: workspace-relative target file; omit it for a project-wide diagnostic summary"
                            }
                        }
                    }
                }
            }),
            _ => continue,
        };
        tools.push(definition);
    }
    Value::Array(tools)
}

/// 启发式声明扫描（对齐 read-file-window.ts OUTLINE_PATTERNS）：多语言常见定义行 + Markdown 章节标题。
fn outline_line(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    let starts_with = |prefixes: &[&str]| prefixes.iter().any(|prefix| trimmed.starts_with(prefix));
    // 行首词提取：第一个空白前的 token。
    let first_word = trimmed.split_whitespace().next().unwrap_or("");
    if first_word.starts_with('#') && first_word.len() <= 4 {
        return true;
    }
    if starts_with(&["function ", "async function ", "export function ", "export default function ", "default function ", "def "]) {
        return true;
    }
    if starts_with(&["class ", "abstract class ", "export class ", "export abstract class ", "interface ", "type ", "enum ", "namespace ", "export interface ", "export type ", "export enum ", "export namespace "]) {
        return true;
    }
    if starts_with(&["pub fn ", "pub async fn ", "async fn ", "fn ", "pub struct ", "pub enum ", "pub trait ", "struct ", "impl ", "trait ", "mod ", "func "]) {
        return true;
    }
    if starts_with(&["public ", "private ", "protected ", "internal "]) && trimmed.contains('(') {
        return true;
    }
    // const/let/var 箭头函数或 function 赋值。
    if (starts_with(&["const ", "let ", "var ", "export const ", "export let ", "export var "]) || first_word.ends_with("=>"))
        && (trimmed.contains("=>") || trimmed.contains("function"))
    {
        return true;
    }
    false
}

/// 区间不足最小行数时以中点为锚向两侧补足（对齐 read-file-window.ts expandReadFileWindow）。
fn expand_read_file_window(total: usize, start: usize, end: usize, minimum: usize) -> (usize, usize) {
    let safe_total = total.max(1);
    let start = start.clamp(1, safe_total);
    let end = end.clamp(1, safe_total);
    if minimum <= 1 || end - start + 1 >= minimum {
        return (start, end);
    }
    let midpoint = (start + end) / 2;
    let half = (minimum - 1) / 2;
    let expanded_start = midpoint.saturating_sub(half).max(1);
    let expanded_end = (expanded_start + minimum - 1).min(safe_total);
    let expanded_start = expanded_end.saturating_sub(minimum - 1).max(1);
    (expanded_start, expanded_end)
}

fn tool_read_file(root: &str, args: &Value, minimum_lines: usize) -> Result<String, String> {
    let path = resolve(root, args.get("path").and_then(Value::as_str).ok_or("缺少 path")?)?;
    let bytes = std::fs::read(&path).map_err(|error| format!("{}：{error}", path.display()))?;
    // 登记「本轮已读」：write_file 整写覆盖守卫据此放行。
    crate::agent::note_read_file(root, args.get("path").and_then(Value::as_str).unwrap_or_default());
    let (text, _) = crate::files::decode_text_public(&bytes);
    // 对齐 Electron 版：按行拆分并输出 `N | ` 前缀，edit_file 报错中的行号才能映射回去。
    let lines: Vec<&str> = text.split('\n').map(|line| line.trim_end_matches('\r')).collect();
    let total = lines.len();
    if total == 0 {
        return Ok(String::new());
    }
    // 轮廓模式：只扫声明行，不读正文（对齐 agent.ts mode=outline）。
    if args.get("mode").and_then(Value::as_str) == Some("outline") {
        let entries: Vec<(usize, &str)> = lines
            .iter()
            .enumerate()
            .filter(|(_, line)| outline_line(line))
            .map(|(index, line)| (index + 1, *line))
            .collect();
        if entries.is_empty() {
            return Ok(format!(
                "未在 {} 找到常见声明结构（函数/类/导出/章节）。该文件可能是数据或口语正文，请用 mode=lines 按区间读取。",
                relative(root, &path)
            ));
        }
        let mut kept: Vec<String> = Vec::new();
        let mut used = 0usize;
        for (line_number, line) in &entries {
            let row = format!("{line_number} | {}", line.trim().chars().take(160).collect::<String>());
            if used + row.len() + 1 > MAX_TOOL_OUTPUT && !kept.is_empty() {
                break;
            }
            used += row.len() + 1;
            kept.push(row);
        }
        let mut result = format!(
            "<file_outline path=\"{}\" declarations=\"{}\" total_lines=\"{total}\">\n以下是该文件的声明结构清单（行号 | 声明），用于快速定位；本次未读取正文，编辑前必须用 mode=lines 精读目标区间。\n{}",
            relative(root, &path),
            kept.len(),
            kept.join("\n")
        );
        if kept.len() < entries.len() {
            result.push_str(&format!("\n[清单超过本次预算，仅展示前 {}/{} 条]", kept.len(), entries.len()));
        } else if entries.len() > 400 {
            result.push_str("\n[声明超过 400 条，仅展示前 400 条]");
        }
        result.push_str("\n</file_outline>");
        return Ok(result);
    }
    // around_line 锚点读取：上下各 context_lines 行（默认 50），对齐 agent.ts。
    let positive = |key: &str| -> Option<usize> {
        args.get(key)
            .and_then(Value::as_u64)
            .filter(|value| *value >= 1)
            .map(|value| value as usize)
    };
    let around_line = positive("around_line").map(|value| value.min(total));
    let context_lines = positive("context_lines").unwrap_or(50);
    let requested_start = match around_line {
        Some(anchor) => anchor.saturating_sub(context_lines).max(1),
        None => args
            .get("start_line")
            .and_then(Value::as_u64)
            .filter(|value| *value >= 1)
            .map(|value| (value as usize).min(total))
            .unwrap_or(1),
    };
    let requested_end = match around_line {
        Some(anchor) => (anchor + context_lines).min(total),
        None => args
            .get("end_line")
            .and_then(Value::as_u64)
            .filter(|value| *value >= 1)
            .map(|value| (value as usize).min(total))
            .unwrap_or(total),
    };
    let (start, end) = expand_read_file_window(total, requested_start, requested_end, minimum_lines);
    if end < start {
        return Err(format!("读取区间无效：{start}-{end}"));
    }
    let expand_notice = if start < requested_start || end > requested_end {
        format!("[最小读取行数 {minimum_lines}：请求区间 {requested_start}-{requested_end} 已按中点自动扩展为 {start}-{end}]\n\n")
    } else {
        String::new()
    };
    // 按行预算：截断点永远落在整行边界，并直接给出续读行号。
    let mut rows: Vec<String> = Vec::new();
    let mut used = 0usize;
    let mut returned_end = start - 1;
    for line in start..=end {
        let row = format!("{line} | {}", lines[line - 1]);
        if used + row.len() + 1 > MAX_TOOL_OUTPUT && !rows.is_empty() {
            break;
        }
        used += row.len() + 1;
        rows.push(row);
        returned_end = line;
    }
    let mut result = format!("{expand_notice}{}", rows.join("\n"));
    if returned_end < end {
        result.push_str(&format!(
            "\n\n[本次结果预算内只返回第 {start}-{returned_end} 行（文件共 {total} 行）；如需后续内容，请从 start_line={}、end_line={} 继续调用 read_file。]",
            returned_end + 1,
            end
        ));
    }
    // 实际返回区间上报（对齐 Electron actualReadRanges）：渲染层的操作卡
    // 标题用真实行区间 + 总行数覆盖开始时的预展值（含扩展/预算裁剪）。
    // agent/chat 循环串行执行工具，单槽 map 无竞争。
    record_last_read_range(start, returned_end, total);
    Ok(result)
}

/// read_file 实际返回区间（对齐 Electron actualReadRanges 的单调用粒度）。
#[derive(Clone, Copy)]
pub struct LastReadRange {
    pub start: usize,
    pub end: usize,
    pub total_lines: usize,
}

fn last_read_range_slot() -> &'static Mutex<Option<LastReadRange>> {
    static SLOT: OnceLock<Mutex<Option<LastReadRange>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn record_last_read_range(start: usize, end: usize, total_lines: usize) {
    if let Ok(mut slot) = last_read_range_slot().lock() {
        *slot = Some(LastReadRange { start, end, total_lines });
    }
}

/// 取走最近一次 read_file 的实际返回区间（消费语义：附到 tool result 事件后清空）。
pub fn take_last_read_range() -> Option<LastReadRange> {
    last_read_range_slot().lock().ok()?.take()
}

/// 目录树展开（对齐 files.ts buildFileTree + agent.ts list_directory：最多三层，目录优先）。
fn list_directory_tree(root: &str, directory: &Path, depth: usize, entries: &mut Vec<(bool, String)>) {
    if depth > 3 {
        return;
    }
    let Ok(read_dir) = std::fs::read_dir(directory) else { return };
    let mut children: Vec<std::fs::DirEntry> = read_dir.flatten().collect();
    // 对齐 compareWorkspaceEntries：目录在前，同类按名称排序。
    children.sort_by(|left, right| {
        let left_dir = left.file_type().map(|value| value.is_dir()).unwrap_or(false);
        let right_dir = right.file_type().map(|value| value.is_dir()).unwrap_or(false);
        right_dir.cmp(&left_dir).then_with(|| {
            left.file_name().to_string_lossy().to_lowercase().cmp(&right.file_name().to_string_lossy().to_lowercase())
        })
    });
    for entry in children {
        let name = entry.file_name().to_string_lossy().to_string();
        if is_ignored_name(&name) {
            continue;
        }
        let is_dir = entry.file_type().map(|value| value.is_dir()).unwrap_or(false);
        entries.push((is_dir, relative(root, &entry.path())));
        if is_dir && depth < 3 {
            list_directory_tree(root, &entry.path(), depth + 1, entries);
        }
    }
}

fn tool_list_directory(root: &str, args: &Value) -> Result<String, String> {
    let path = resolve(
        root,
        args.get("path").and_then(Value::as_str).unwrap_or("."),
    )?;
    let mut entries: Vec<(bool, String)> = Vec::new();
    list_directory_tree(root, &path, 1, &mut entries);
    // 对齐 Electron 版：条目超过 300 截断并提示收窄。
    let mut result = entries
        .iter()
        .map(|(is_dir, path)| format!("{}\t{path}", if *is_dir { "directory" } else { "file" }))
        .collect::<Vec<_>>()
        .join("\n");
    if entries.len() > 300 {
        result = entries[..300]
            .iter()
            .map(|(is_dir, path)| format!("{}\t{path}", if *is_dir { "directory" } else { "file" }))
            .collect::<Vec<_>>()
            .join("\n");
        result.push_str(&format!("\n\n条目超过 300 已截断（共 {} 条）；请传入更具体的 path，或用 grep 定位目标文件。", entries.len()));
    }
    Ok(truncate(&result))
}

/// glob → 锚定正则（对齐 path-find.ts globToRegExp）：`**/` 跨层级、`*` 不跨 `/`、
/// `?` 单字符；不含 `/` 的模式按任意层级匹配；大小写不敏感。
fn glob_to_regex(pattern: &str) -> String {
    let normalized = pattern.trim().replace('\\', "/");
    let mut trimmed = normalized.as_str();
    while let Some(rest) = trimmed.strip_prefix("./") {
        trimmed = rest;
    }
    let anchored = if trimmed.contains('/') {
        trimmed.to_string()
    } else {
        format!("**/{trimmed}")
    };
    let mut source = String::from("(?i)^");
    let chars: Vec<char> = anchored.chars().collect();
    let mut index = 0usize;
    while index < chars.len() {
        match chars[index] {
            '*' => {
                if chars.get(index + 1) == Some(&'*') {
                    if chars.get(index + 2) == Some(&'/') {
                        source.push_str("(?:[^/]+/)*");
                        index += 2;
                    } else {
                        source.push_str(".*");
                    }
                } else {
                    source.push_str("[^/]*");
                }
            }
            '?' => source.push_str("[^/]"),
            character => {
                if ".*+?^${}()|[\\]".contains(character) {
                    source.push('\\');
                }
                source.push(character);
            }
        }
        index += 1;
    }
    source.push('$');
    source
}

fn tool_find_path(root: &str, args: &Value) -> Result<String, String> {
    let pattern = args.get("pattern").and_then(Value::as_str).ok_or("缺少 pattern")?;
    if pattern.trim().is_empty() {
        return Err("find_path 缺少 glob 参数".into());
    }
    let scope = resolve(root, args.get("path").and_then(Value::as_str).unwrap_or("."))?;
    let regex_source = glob_to_regex(pattern);
    let regex = regex::Regex::new(&regex_source).map_err(|error| error.to_string())?;
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|value| (value.clamp(1, 1000)) as usize)
        .unwrap_or(200);
    let mut matches = Vec::new();
    let mut scanned = 0usize;
    let mut truncated = false;
    // scope 本身是文件时直接参与匹配（对齐 path-find.ts scopeStat.isFile 分支）。
    if scope.is_file() {
        let relative_path = relative_to(&scope.parent().unwrap_or(scope.as_path()), &scope);
        let name = scope.file_name().map(|value| value.to_string_lossy().to_string()).unwrap_or_default();
        if regex.is_match(&relative_path) || regex.is_match(&name) {
            matches.push(relative_path);
        }
    } else {
        let walker = walkdir::WalkDir::new(&scope)
            .max_depth(14)
            .into_iter()
            .filter_entry(|entry| entry.depth() == 0 || !is_ignored_name(&entry.file_name().to_string_lossy()));
        for entry in walker.filter_map(|entry| entry.ok()) {
            // 对齐 SEARCH_FILE_CAP：扫描条目超过 60000 即截断，避免巨型目录树烧完预算。
            if scanned >= 60_000 {
                truncated = true;
                break;
            }
            scanned += 1;
            let relative_path = relative_to(&scope, entry.path());
            if relative_path.is_empty() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().is_dir();
            if regex.is_match(&relative_path) || regex.is_match(&name) {
                matches.push(if is_dir { format!("{relative_path}/") } else { relative_path });
                if matches.len() >= limit {
                    truncated = true;
                    break;
                }
            }
        }
    }
    // 0 命中返回空串时，模型分不清「查了没有」和「出错没输出」——给出显式回执。
    if matches.is_empty() {
        return Ok("(无匹配：工作区内没有命中该 glob 的路径；目标可能在工作区之外)".to_string());
    }
    let mut output = truncate(&matches.join("\n"));
    if truncated {
        output.push_str("\n\n[hint] 结果已达上限或被截断；请收窄 glob 或用 path 限定子目录。");
    }
    Ok(output)
}

async fn tool_grep(root: &str, args: &Value, context_lines: usize) -> Result<String, String> {
    let pattern = args.get("pattern").and_then(Value::as_str).ok_or("缺少 pattern")?;
    if pattern.trim().is_empty() {
        return Err("grep 缺少 pattern".into());
    }
    // 默认字面匹配（-F），regex=true 才按正则解析；对齐 Electron 版默认语义。
    let regex_mode = args.get("regex").and_then(Value::as_bool).unwrap_or(false);
    let include_pattern = args
        .get("include_pattern")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mode = args.get("mode").and_then(Value::as_str).unwrap_or("content");
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
    let results = crate::files::files_search_scoped(root, pattern, Some(regex_mode), include_pattern, context_lines).await?;
    let total = results.len();
    // 每文件命中分布（对齐 Electron 版 perFileTop）。
    let mut per_file: Vec<(String, usize)> = Vec::new();
    for result in &results {
        let path = result.get("path").and_then(Value::as_str).unwrap_or_default().to_string();
        match per_file.iter_mut().find(|(cached, _)| *cached == path) {
            Some((_, count)) => *count += 1,
            None => per_file.push((path, 1)),
        }
    }
    let mut output = String::new();
    if mode == "files" || mode == "count" {
        // files/count 模式：只列文件名或计数，极便宜。
        let mut sorted: Vec<(String, usize)> = per_file;
        sorted.sort_by(|left, right| right.1.cmp(&left.1));
        output.push_str(&format!("共 {total} 条命中、{} 个文件：\n", sorted.len()));
        for (path, count) in sorted.iter().take(200) {
            let display = relative(root, Path::new(path));
            if mode == "files" {
                output.push_str(&format!("{display}\n"));
            } else {
                output.push_str(&format!("{display}: {count}\n"));
            }
        }
        if sorted.len() > 200 {
            output.push_str(&format!("\n共 {} 个文件，仅展示前 200；请收窄 pattern。", sorted.len()));
        }
    } else {
        // content 模式：不限量装页（对齐 Electron「全部命中参与排序，
        // 真正进入上下文的数量由单条结果预算决定」）——按字符预算贪心装行，
        // 预算内全给；装不完的才 more=true 留 offset 续取。
        // 旧版硬编码 take(200) 会让高频词（命中 500+）被迫分页续取，
        // 模型反复用相同/相近参数 grep，撞上重复调用签名被截断重发。
        let available: Vec<&Value> = results.iter().skip(offset).collect();
        let budget_left = MAX_TOOL_OUTPUT.saturating_sub(400); // 留续取提示与论文缓存余量
        let mut page: Vec<&Value> = Vec::new();
        let mut acc = 0usize;
        for candidate in &available {
            let result = *candidate;
            let path = result.get("path").and_then(Value::as_str).unwrap_or_default();
            let row_len = relative(root, Path::new(path)).chars().count()
                + result.get("line").and_then(Value::as_u64).map(|v| v.to_string().len()).unwrap_or(0)
                + result.get("preview").and_then(Value::as_str).map(|v| v.chars().count()).unwrap_or(0)
                + 4;
            if acc + row_len > budget_left && !page.is_empty() {
                break;
            }
            acc += row_len;
            page.push(result);
        }
        let lines: Vec<String> = page
            .iter()
            .map(|result| {
                let path = result.get("path").and_then(Value::as_str).unwrap_or_default();
                format!(
                    "{}:{}: {}",
                    relative(root, Path::new(path)),
                    result.get("line").and_then(Value::as_u64).unwrap_or(0),
                    result.get("preview").and_then(Value::as_str).unwrap_or_default()
                )
            })
            .collect();
        output.push_str(&format!("共 {total} 条命中、{} 个文件：\n", per_file.len()));
        let top: Vec<String> = per_file
            .iter()
            .take(5)
            .map(|(path, count)| format!("{}({count})", relative(root, Path::new(path))))
            .collect();
        output.push_str(&format!("命中最多：{}\n\n", top.join("、")));
        output.push_str(&lines.join("\n"));
        let more = offset + page.len() < total;
        if more {
            // 位置契约放头部同款句式：先报「本次显示区间 / 总量」，
            // 再给出唯一续取动作（同参数 + offset=续取位）——对齐 Hermes
            // search_files 的分页语言，模型不可能把「续取」误读成「重新裸 grep」。
            let shown_from = offset + 1;
            let shown_to = offset + page.len();
            output.push_str(&format!(
                "\n\n[分页] 本次显示第 {shown_from}-{shown_to} 条，共 {total} 条（剩余 {} 条未显示）。\n续取剩余命中：用完全相同的 pattern 与范围，只把 offset 改为 {shown_to}，再调用一次 grep。不要从 offset=0 重发，不要换参数重搜，不要猜测未显示的内容。",
                total - shown_to
            ));
        }
    }
    // 网页缓存检索分支（60 分钟 TTL，与论文缓存同机制）：grep 也能搜网页缓存目录。
    let include_web = args.get("include_web").and_then(Value::as_bool).unwrap_or(true);
    if include_web {
        let web_dir = crate::web_tools::web_cache_directory();
        if web_dir.exists() {
            let web_matches = crate::files::files_search_scoped(
                web_dir.to_string_lossy().as_ref(), pattern, Some(false), None, 1
            ).await.unwrap_or_default();
            if !web_matches.is_empty() {
                output.push_str(&format!("\n\n网页缓存命中 {} 条（TTL 60 分钟）：", web_matches.len()));
                for match_item in web_matches.iter().take(10) {
                    let path = match_item.get("path").and_then(Value::as_str).unwrap_or("");
                    let cache_id = std::path::Path::new(path)
                        .file_stem()
                        .map(|v| v.to_string_lossy().to_string())
                        .unwrap_or_default();
                    let preview = match_item.get("preview").and_then(Value::as_str).unwrap_or("");
                    let line = match_item.get("line").and_then(Value::as_u64).unwrap_or(0);
                    output.push_str(&format!("\n- [缓存 {cache_id}] 行 {line}: {preview}"));
                }
                output.push_str("\n用 read 工具传入缓存文件路径可读取网页缓存全文。");
            }
        }
    }
    // 论文缓存检索（对齐 agent.ts grep 的 searchPaperCache 并行分支）：
    // include_papers=false 可关；命中带页码/行号/上下文，正文不直接进上下文。
    let include_papers = args.get("include_papers").and_then(Value::as_bool).unwrap_or(true);
    if include_papers {
        let paper_matches = crate::paper_cache::search_paper_cache(pattern, 40).await;
        if !paper_matches.is_empty() {
            output.push_str(&format!("\n\n论文缓存命中 {} 条（TTL 60 分钟）：", paper_matches.len()));
            for match_item in paper_matches.iter().take(20) {
                let cache_id = match_item.get("cacheId").and_then(Value::as_str).unwrap_or_default();
                output.push_str(&format!(
                    "\n- {}（第 {} 页，行 {}）{}",
                    match_item.get("title").and_then(Value::as_str).unwrap_or_default(),
                    match_item.get("page").and_then(Value::as_u64).map(|value| value.to_string()).unwrap_or_else(|| "?".into()),
                    match_item.get("line").and_then(Value::as_u64).unwrap_or(0),
                    match_item.get("preview").and_then(Value::as_str).unwrap_or_default()
                ));
                if let Some(context) = match_item.get("context").and_then(Value::as_str) {
                    output.push_str(&format!("\n{context}"));
                }
                output.push_str(&format!("\n  全文：@papers/{cache_id}.txt"));
            }
        }
    }
    Ok(truncate(&output))
}

/// 去 ANSI 转义序列（CSI / OSC / DCS·SOS·PM·APC / Fe 四支，顺序不可调换；载荷设上限防回溯爆炸）。
pub fn strip_ansi(value: &str) -> String {
    static ANSI: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let ansi = ANSI.get_or_init(|| {
        regex::Regex::new(
            r"\u{1b}(?:\[[0-?]*[ -/]*[@-~]|\][^\u{7}\u{1b}]{0,4096}(?:\u{7}|\u{1b}\\)|[PX^_][^\u{1b}]{0,4096}\u{1b}\\|[@-Z\\-_])",
        )
        .unwrap()
    });
    ansi.replace_all(value, "").to_string()
}

/// 把一段终端文本收拾成可读纯文本（对齐 terminal-encoding.ts sanitizeTerminalText）：
/// 统一换行、去 ANSI 转义序列、去 C0 控制符（保留 \t \n \r）。
fn sanitize_terminal_text(value: &str) -> String {
    if value.is_empty() {
        return value.to_string();
    }
    // 除 \t(09)、\n(0A)、\r(0D) 之外的 C0 控制符与 DEL。
    static CONTROL: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let control = CONTROL.get_or_init(|| {
        regex::Regex::new(r"[\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1f}\u{7f}]").unwrap()
    });
    let unified = value.replace("\r\n", "\n");
    control.replace_all(&strip_ansi(&unified), "").to_string()
}

/// 保留 ANSI 颜色码（供 UI 渲染彩色终端）：只去 ESC(0x1b) 以外的 C0 控制符，
/// `\u{1b}[32m` 这类转义序列原样保留，前端用 ansi-to-react 渲染成颜色。
fn sanitize_terminal_text_keep_ansi(value: &str) -> String {
    if value.is_empty() {
        return value.to_string();
    }
    static CONTROL_KEEP_ESC: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let control = CONTROL_KEEP_ESC.get_or_init(|| {
        regex::Regex::new(r"[\u{0}-\u{8}\u{b}\u{c}\u{e}-\u{1a}\u{1c}-\u{1f}\u{7f}]").unwrap()
    });
    control.replace_all(&value.replace("\r\n", "\n"), "").to_string()
}

/// UTF-16LE 判定（对齐 terminal-encoding.ts looksLikeUtf16Le）：带 BOM 直接认定；
/// 无 BOM 时看奇数位 NUL 比例——UTF-16LE 的 ASCII 文本每隔一个字节就是 0x00。
fn looks_like_utf16_le(bytes: &[u8]) -> bool {
    if bytes.len() < 8 {
        return false;
    }
    if bytes[0] == 0xff && bytes[1] == 0xfe {
        return true;
    }
    let samples = &bytes[..bytes.len().min(1024)];
    let mut pairs = 0usize;
    let mut nul_at_odd = 0usize;
    let mut index = 1usize;
    while index < samples.len() {
        pairs += 1;
        if samples[index] == 0x00 {
            nul_at_odd += 1;
        }
        index += 2;
    }
    pairs > 0 && nul_at_odd * 4 >= pairs * 3
}

/// 命令输出解码（对齐 terminal-encoding.ts TerminalOutputDecoder）：
/// UTF-16LE 锁定判定 → 否则按 0x0A 切行逐行解（UTF-8 严格 → GBK 回退，
/// 混合流各归各位）→ 统一去 ANSI 与控制符。
fn decode_output_bytes(bytes: &[u8], keep_ansi: bool) -> String {
    if looks_like_utf16_le(bytes) {
        let mut payload = bytes;
        if payload.len() >= 2 && payload[0] == 0xff && payload[1] == 0xfe {
            payload = &payload[2..];
        }
        let units: Vec<u16> = payload
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        let decoded: String = String::from_utf16_lossy(&units);
        let trimmed = decoded.trim_start_matches('\u{feff}');
        return if keep_ansi {
            sanitize_terminal_text_keep_ansi(trimmed)
        } else {
            sanitize_terminal_text(trimmed)
        };
    }
    // 按 0x0A 切行（含换行符本身），逐行先试严格 UTF-8、失败回退 GBK。
    let mut decoded = String::with_capacity(bytes.len());
    let mut start = 0usize;
    for (index, byte) in bytes.iter().enumerate() {
        if *byte != 0x0a {
            continue;
        }
        let line = &bytes[start..=index];
        match std::str::from_utf8(line) {
            Ok(text) => decoded.push_str(text),
            Err(_) => {
                let (cow, _, _) = encoding_rs::GBK.decode(line);
                decoded.push_str(&cow);
            }
        }
        start = index + 1;
    }
    if start < bytes.len() {
        let rest = &bytes[start..];
        match std::str::from_utf8(rest) {
            Ok(text) => decoded.push_str(text),
            Err(_) => {
                let (cow, _, _) = encoding_rs::GBK.decode(rest);
                decoded.push_str(&cow);
            }
        }
    }
    if keep_ansi {
        sanitize_terminal_text_keep_ansi(&decoded)
    } else {
        sanitize_terminal_text(&decoded)
    }
}

// ── 工具结果预算与改动统计（对齐 agent-workflow.ts）───────────────────────

/// 工具结果预算（对齐 toolResultCharBudget）：单条结果控制在窗口约三分之一
/// （中英混排按 0.6 字符/Token 折算），未知窗口时取保守值 12000。
pub fn tool_result_char_budget(context_limit_tokens: u64) -> usize {
    if context_limit_tokens == 0 {
        12_000
    } else {
        ((context_limit_tokens as f64 * 0.6).floor().max(6_000.0)) as usize
    }
}

fn format_thousands(value: usize) -> String {
    let digits = value.to_string();
    let mut output = String::new();
    for (index, ch) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index) % 3 == 0 {
            output.push(',');
        }
        output.push(ch);
    }
    output
}

/// 诚实截断（对齐 fitTextToBudget）：任何裁剪都附带省略量提示，禁止静默腰斩。
/// head_tail=true 用于命令输出这类关键信息（报错）在末尾的文本。
pub fn fit_text_to_budget(text: &str, budget: usize, head_tail: bool) -> String {
    let total = text.chars().count();
    if total <= budget {
        return text.to_string();
    }
    let omitted = total - budget;
    let notice = format!(
        "\n\n[…工具输出超过本次结果预算，已省略 {} 字符；不要基于片段猜测省略内容，可收窄查询、分页续取或改读指定区间…]",
        format_thousands(omitted)
    );
    let content_budget = budget.saturating_sub(notice.trim_start().chars().count());
    if !head_tail {
        let head: String = text.chars().take(content_budget).collect();
        return format!("{head}{notice}");
    }
    let chars: Vec<char> = text.chars().collect();
    let head_len = (content_budget * 62 / 100).max(1);
    let tail_len = content_budget.saturating_sub(head_len).max(1);
    let head: String = chars[..head_len.min(chars.len())].iter().collect();
    let tail_start = chars.len().saturating_sub(tail_len);
    let tail: String = chars[tail_start..].iter().collect();
    format!("{head}{notice}\n{tail}")
}

/// 工具结果按模型预算裁剪（对齐 toolResultForModel）：read_file 兜底并告知续读方式，
/// terminal 用 head-tail 保留末尾报错。
pub fn tool_result_for_model(tool_name: &str, result: &str, budget: usize) -> String {
    if result.chars().count() <= budget {
        return result.to_string();
    }
    if tool_name == "read_file" {
        let keep = budget.saturating_sub(160);
        let head: String = result.chars().take(keep).collect();
        return format!(
            "{head}\n\n[read_file 返回内容超过本次上下文预算，内容不完整；请从已返回的最后一行之后继续按行号区间调用 read_file。]"
        );
    }
    fit_text_to_budget(result, budget, tool_name == "terminal")
}

/// 写类工具的行级增量统计（对齐 summarizeDiffStats）：去掉首尾相同行后，
/// 统计中段差异行数；before 快照来自执行时存入 args 的 __before/__beforeExists。
pub fn write_diff_stats(root: &str, args: &Value) -> Option<Value> {
    let relative = args.get("path").and_then(Value::as_str)?;
    let after = std::fs::read_to_string(resolve(root, relative).ok()?).ok()?;
    let before_exists = args.get("__beforeExists").and_then(Value::as_bool).unwrap_or(false);
    let before_lines: Vec<String> = if before_exists {
        args.get("__before")
            .and_then(Value::as_str)
            .map(|value| value.split('\n').map(|line| line.trim_end_matches('\r').to_string()).collect())
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let after_lines: Vec<String> = after.split('\n').map(|line| line.trim_end_matches('\r').to_string()).collect();
    let mut head = 0usize;
    while head < before_lines.len() && head < after_lines.len() && before_lines[head] == after_lines[head] {
        head += 1;
    }
    let mut before_tail = before_lines.len() as i64 - 1;
    let mut after_tail = after_lines.len() as i64 - 1;
    while before_tail >= head as i64 && after_tail >= head as i64 && before_lines[before_tail as usize] == after_lines[after_tail as usize] {
        before_tail -= 1;
        after_tail -= 1;
    }
    let removed = (before_tail - head as i64 + 1).max(0) as u64;
    let added = (after_tail - head as i64 + 1).max(0) as u64;
    Some(json!({ "added": added, "removed": removed }))
}

/// head/tail 行截断（对齐 agent-workflow.ts truncateOutputByLines）。
fn truncate_output_by_lines(output: &str, head_lines: Option<usize>, tail_lines: Option<usize>) -> String {
    if head_lines.is_none() && tail_lines.is_none() {
        return output.to_string();
    }
    let lines: Vec<&str> = output.split('\n').collect();
    match (head_lines, tail_lines) {
        (Some(head), Some(tail)) => {
            if lines.len() <= head + tail {
                return output.to_string();
            }
            let omitted = lines.len() - head - tail;
            let mut parts: Vec<String> = Vec::new();
            if head > 0 {
                parts.push(lines[..head].join("\n"));
            }
            parts.push(format!("…[中间 {omitted} 行已省略]…"));
            if tail > 0 {
                parts.push(lines[lines.len() - tail..].join("\n"));
            }
            parts.join("\n\n")
        }
        (Some(head), None) => {
            if lines.len() <= head {
                return output.to_string();
            }
            format!("{}\n\n…[尾部 {} 行已省略]…", lines[..head].join("\n"), lines.len() - head)
        }
        (None, Some(tail)) => {
            if lines.len() <= tail {
                return output.to_string();
            }
            format!("…[开头 {} 行已省略]…\n\n{}", lines.len() - tail, lines[lines.len() - tail..].join("\n"))
        }
        (None, None) => output.to_string(),
    }
}

async fn tool_terminal(root: &str, args: &Value, terminal_shell: &str) -> Result<String, String> {
    let command = args.get("command").and_then(Value::as_str).ok_or("缺少 command")?;
    let cwd_arg = args
        .get("cd")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("");
    let cwd = if cwd_arg.is_empty() {
        PathBuf::from(root)
    } else {
        resolve(root, cwd_arg)?
    };
    let timeout_ms = args
        .get("timeout_ms")
        .and_then(Value::as_u64)
        .map(|value| value.clamp(1000, 600_000))
        .unwrap_or(120_000);
    let head_lines = args.get("head_lines").and_then(Value::as_u64).map(|value| value.min(100_000) as usize);
    let tail_lines = args.get("tail_lines").and_then(Value::as_u64).map(|value| value.min(100_000) as usize);
    // 根据用户选择的 terminal shell 执行命令。
    let command_text = command.to_string();
    // cmd mode: block powershell/pwsh at the root so the model must use pure cmd syntax.
    if terminal_shell == "cmd" {
        let first_token = command_text.trim().split_whitespace().next().unwrap_or("").to_ascii_lowercase();
        let mut blocked = false;
        for t in ["powershell", "powershell.exe", "pwsh", "pwsh.exe"] {
            if t == first_token.as_str() {
                blocked = true;
            }
        }
        if blocked {
            return Err("CMD mode does not allow powershell/pwsh: write cmd commands directly (type/findstr/more/rg), do not wrap in powershell -Command.".to_string());
        }
    }
    let mut command = match terminal_shell {
        "cmd" => {
            // 方案 A：临时文件中转，绕开 list2cmdline 对内部引号的转义。
            // 命令写入 .cmd 文件（裸引号原样保留），cmd 执行文件内容。
            let temp_cmd = std::env::temp_dir().join(format!("lyra-cmd-{}-{}.cmd", std::process::id(), chrono::Utc::now().timestamp_millis()));
            // GBK 编码：cmd.exe 按 OEM 代码页 936(GBK) 读文件，中文参数才能正确传递。
            let (gbk_bytes, _, _) = encoding_rs::GBK.encode(&command_text);
            if let Err(e) = std::fs::write(&temp_cmd, gbk_bytes.as_ref()) {
                return Err(format!("写入临时 cmd 文件失败：{e}"));
            }
            let mut builder = tokio::process::Command::new("cmd.exe");
            crate::commands::no_console_window(&mut builder);
            builder.arg("/C").arg(&temp_cmd);
            // 命令完成后删除临时文件（后台任务，不阻塞返回）。
            let cleanup_path = temp_cmd.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let _ = std::fs::remove_file(&cleanup_path);
            });
            builder
        }
        "bash" => {
            let mut builder = tokio::process::Command::new("bash");
            builder.arg("-c").arg(&command_text);
            builder
        }
        // 默认 pwsh7（Windows）或 sh（非 Windows）
        _ => {
            #[cfg(windows)]
            {
                let script = format!(
                    "[Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8; {command_text}"
                );
                let mut bytes: Vec<u8> = Vec::with_capacity(script.len() * 2);
                for unit in script.encode_utf16() {
                    bytes.extend_from_slice(&unit.to_le_bytes());
                }
                let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
                let mut builder = tokio::process::Command::new("pwsh.exe");
                crate::commands::no_console_window(&mut builder);
                builder
                    .arg("-NoProfile")
                    .arg("-NonInteractive")
                    .arg("-EncodedCommand")
                    .arg(encoded);
                builder
            }
            #[cfg(not(windows))]
            {
                let mut builder = tokio::process::Command::new("sh");
                builder.arg("-c").arg(&command_text);
                builder
            }
        }
    };
    command.current_dir(&cwd);
    // 命令环境（对齐 commandEnvironment）：Python 不缓冲 + 系统代理兜底。
    crate::commands::apply_command_environment(&mut command);
    command.stdout(std::process::Stdio::piped());
    command.stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(|error| error.to_string())?;
    let start = std::time::Instant::now();

    // 流式读取 stdout/stderr（对齐 Electron 版 spawn + 逐行读）：逐行解码、
    // 累积输出、实时发 tool_progress 事件让渲染层操作块滚动追加。
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_text;
    let stderr_text;
    let progress_cap = 2_000_000usize; // 对齐 TOOL_RESULT_UI_PROGRESS_CHAR_CAP

    let stdout_reader: tokio::task::JoinHandle<Result<Vec<u8>, std::io::Error>> = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let Some(mut pipe) = stdout_pipe else { return Ok(Vec::new()) };
        let mut buf = Vec::new();
        pipe.read_to_end(&mut buf).await?;
        Ok(buf)
    });
    let stderr_reader: tokio::task::JoinHandle<Result<Vec<u8>, std::io::Error>> = tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let Some(mut pipe) = stderr_pipe else { return Ok(Vec::new()) };
        let mut buf = Vec::new();
        pipe.read_to_end(&mut buf).await?;
        Ok(buf)
    });

    // 超时包装：子进程退出或超时后收割两个管道。
    // 让位检测（对齐 Electron guidanceWaitTimer 250ms 轮询）：命令运行期间
    // 用户补充消息到达时提前返回，命令继续后台跑，输出经后台队列送达。
    let mut yield_result: Option<String> = None;
    // 让位时管道 reader 暂存：正常路径继续收割；让位路径不读（子进程没退出，
    // read_to_end 不返回），完整输出由后续 drain 从后台队列取。
    let mut stdout_reader = Some(stdout_reader);
    let mut stderr_reader = Some(stderr_reader);
    let status = loop {
        match tokio::time::timeout(Duration::from_millis(250), child.wait()).await {
            Ok(result) => break result.map_err(|error| error.to_string())?,
            Err(_) => {
                // 250ms 一轮：检查让位条件 + 超时上限。
                let request_id = current_progress_request_id();
                if take_terminal_yield(&request_id) {
                    // 让位：入队占位（命令还在跑，完整输出稍后由后台任务补送）。
                    let background_output = format!(
                        "退出码 -1（仍在后台运行）\n--- stdout ---\n(命令仍在运行，输出尚未结束)\n--- stderr ---\n(命令仍在运行，输出尚未结束)"
                    );
                    crate::tools::push_background_command_output(&request_id, background_output);
                    let command_preview: String = command_text.chars().take(500).collect();
                    let cwd_display = relative(root, &cwd);
                    yield_result = Some(format!(
                        "{{\"stillRunning\":true,\"command\":\"{}\",\"cwd\":\"{}\",\"note\":\"命令仍在后台运行（尚未结束）。用户补充消息已到达，主循环将先处理用户引导；命令输出将在结束后随后续消息送达。可先按用户新要求继续推理，或自行决定是否等待命令结果。\"}}",
                        command_preview.replace('\\', "\\\\").replace('"', "\\\""),
                        cwd_display
                    ));
                    break std::process::ExitStatus::default();
                }
                if start.elapsed().as_millis() as u64 >= timeout_ms {
                    break Err(format!("命令超时（{timeout_ms} 毫秒）"))?;
                }
            }
        }
    };

    // 让位提前返回：stillRunning JSON 直接返回，后台输出已入队。
    if let Some(result) = yield_result {
        // 归还 reader（后台任务继续读，命令结束后输出入队）。
        drop(stdout_reader.take());
        drop(stderr_reader.take());
        return Ok(result);
    }

    let stdout_buf = tokio::time::timeout(Duration::from_secs(2), stdout_reader.unwrap())
        .await
        .ok()
        .and_then(|result| result.ok())
        .and_then(|result| result.ok())
        .unwrap_or_default();
    let stderr_buf = tokio::time::timeout(Duration::from_secs(2), stderr_reader.unwrap())
        .await
        .ok()
        .and_then(|result| result.ok())
        .and_then(|result| result.ok())
        .unwrap_or_default();

    // keep_ansi=true：UI 侧保留颜色码渲染彩色终端；模型侧在 agent.rs 统一 strip。
    stdout_text = decode_output_bytes(&stdout_buf, true);
    stderr_text = decode_output_bytes(&stderr_buf, true);

    // 实时进度发射：整段输出作为一帧（渲染层按行追加，48ms 合并窗口）。
    {
        let request_id = crate::tools::current_progress_request_id();
        let tool_call_id = crate::agent::active_tool_call(&request_id);
        if !tool_call_id.is_empty() {
            let preview: String = stdout_text.chars().take(progress_cap).collect();
            crate::agent::emit_tool_progress(&request_id, &tool_call_id, &preview);
        }
    }

    let stdout = truncate_output_by_lines(&stdout_text, head_lines, tail_lines);
    let stderr = truncate_output_by_lines(&stderr_text, head_lines, tail_lines);
    let exit_code = status.code().unwrap_or(-1);
    // 退出码行着色：成功绿、失败红（ANSI 由前端 ansi-to-react 渲染，模型侧已 strip）。
    let mut text = if exit_code == 0 {
        format!("\u{1b}[32m退出码 {exit_code}\u{1b}[0m")
    } else {
        format!("\u{1b}[31m退出码 {exit_code}\u{1b}[0m")
    };
    if !stdout.trim().is_empty() {
        text.push_str(&format!("\n--- stdout ---\n{stdout}"));
    }
    if !stderr.trim().is_empty() {
        text.push_str(&format!("\n--- stderr ---\n{stderr}"));
    }
    if stdout.trim().is_empty() && stderr.trim().is_empty() {
        text.push_str("\n(无输出)");
    }
    Ok(truncate(&text))
}

/// HTML → 可读正文（对齐 web-tools.ts htmlDocumentToText 的轻量移植）：
/// 去注释/script/style/标签、解实体、收空行。
#[allow(dead_code)]
fn html_to_text(html: &str) -> String {
    let comment = regex::Regex::new(r"(?s)<!--.*?-->").unwrap();
    // 反向引用 \1 在 regex crate 里不支持，按标签名展开（对齐 Electron 版 JS regex）。
    let block = regex::Regex::new(r"(?si)<(?:script|style|noscript)[^>]*>.*?</(?:script|style|noscript)\s*>").unwrap();
    let tag = regex::Regex::new(r"<[^>]+>").unwrap();
    let entity = regex::Regex::new(r"&(#x?[0-9a-fA-F]+|[a-zA-Z]+);").unwrap();
    let blank = regex::Regex::new(r"\n{3,}").unwrap();
    let mut text = comment.replace_all(html, "").to_string();
    text = block.replace_all(&text, "\n").to_string();
    text = tag.replace_all(&text, "\n").to_string();
    text = entity
        .replace_all(&text, |caps: &regex::Captures| unescape_entity(&caps[1]))
        .to_string();
    blank.replace_all(text.trim(), "\n\n").to_string()
}

#[allow(dead_code)]
fn unescape_entity(token: &str) -> String {
    match token {
        "amp" => "&".into(),
        "lt" => "<".into(),
        "gt" => ">".into(),
        "quot" => "\"".into(),
        "apos" => "'".into(),
        "nbsp" => " ".into(),
        "mdash" => "—".into(),
        "ndash" => "–".into(),
        "hellip" => "…".into(),
        "ldquo" => "\u{201c}".into(),
        "rdquo" => "\u{201d}".into(),
        "lsquo" => "\u{2018}".into(),
        "rsquo" => "\u{2019}".into(),
        _ => {
            if let Some(hex) = token.strip_prefix("#x").or_else(|| token.strip_prefix("#X")) {
                u32::from_str_radix(hex, 16).ok().and_then(char::from_u32).map(|value| value.to_string()).unwrap_or_else(|| format!("&{token};"))
            } else if let Some(decimal) = token.strip_prefix('#') {
                decimal.parse::<u32>().ok().and_then(char::from_u32).map(|value| value.to_string()).unwrap_or_else(|| format!("&{token};"))
            } else {
                format!("&{token};")
            }
        }
    }
}

/// 来源类型粗分类（对齐 web-tools.ts webSourceKind 的轻量版）。
#[allow(dead_code)]
fn web_source_kind(url: &str) -> &'static str {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|value| value.host_str().map(str::to_lowercase))
        .unwrap_or_default();
    if host.contains("github") || host.contains("gitlab") || host.contains("gitee") {
        "代码仓库"
    } else if host.contains("wiki") {
        "百科/参考"
    } else if host.contains("zhihu")
        || host.contains("reddit")
        || host.contains("bilibili")
        || host.contains("v2ex")
        || host.contains("stackexchange")
        || host.contains("stackoverflow")
    {
        "社区讨论"
    } else if host.contains("news") || host.contains("sina") || host.contains("sohu") || host.contains("163.com") {
        "新闻"
    } else {
        "网页"
    }
}

#[allow(dead_code)]
async fn tool_fetch(args: Value) -> Result<String, String> {
    let url = args.get("url").and_then(Value::as_str).ok_or("缺少 url")?;
    let parsed = reqwest::Url::parse(url.trim()).map_err(|error| format!("URL 无效：{error}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("fetch 仅支持 http(s) 地址".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        // 浏览器 UA：reqwest 默认 UA 被大量站点直接拦掉（对齐 web-tools.ts）。
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36")
        .build()
        .map_err(|error| error.to_string())?;
    let response = client.get(parsed.clone()).send().await.map_err(|error| error.to_string())?;
    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let blocked_page = regex::Regex::new(
        r"(?i)captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码",
    )
    .unwrap();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let head: String = body.chars().take(2400).collect();
        if blocked_page.is_match(&head) {
            return Err(format!("网页返回 {status}，疑似验证码、登录墙或反爬页面"));
        }
        return Err(format!("网页返回 {status}"));
    }
    if !content_type.is_empty()
        && !content_type.contains("text/")
        && !content_type.contains("html")
        && !content_type.contains("json")
        && !content_type.contains("xml")
        && !content_type.contains("plain")
    {
        return Err(format!("暂不支持此网页内容类型：{content_type}"));
    }
    // 必须在 text() 消费 body 之前取最终 URL（重定向后的地址）。
    let final_url = response.url().as_str().to_string();
    let source = response.text().await.unwrap_or_default();
    let title_regex = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>").unwrap();
    let html_title = title_regex
        .captures(&source)
        .map(|caps| {
            let inner = caps.get(1).map(|value| value.as_str()).unwrap_or("");
            html_to_text(inner)
        })
        .unwrap_or_default();
    let plain_title = regex::Regex::new(r"(?im)^Title:\s*(.+)$")
        .unwrap()
        .captures(&source)
        .map(|caps| caps[1].trim().to_string())
        .unwrap_or_default();
    let title = if html_title.trim().is_empty() { plain_title } else { html_title };
    let is_html = content_type.contains("html")
        || regex::Regex::new(r"(?i)<(?:!doctype\s+html|html|head|body)\b").unwrap().is_match(&source);
    let content = if is_html {
        html_to_text(&source)
    } else {
        // 对齐 web-tools.ts：非 HTML 正文优先取 Markdown Content: 之后的部分。
        regex::Regex::new(r"(?i)Markdown Content:\s*([\s\S]*)")
            .unwrap()
            .captures(&source)
            .map(|caps| caps[1].trim().to_string())
            .unwrap_or_else(|| source.trim().to_string())
    };
    let probe: String = format!("{}\n{}", title, content.chars().take(1600).collect::<String>());
    if blocked_page.is_match(&probe) {
        return Err("网页返回验证码、登录墙或反爬页面，已拒绝作为有效来源".into());
    }
    // 首页/导航页即使能解析也没有证据价值；提示模型改用更具体的关键词搜索。
    let path = parsed.path().trim_end_matches('/');
    if path.chars().count() <= 1 && content.chars().count() < 800 {
        return Err(
            "该地址是站点首页或入口页，正文只有导航内容，不含可核验信息。请改用搜索带具体主题词的页面（如“site:域名 主题词”）。".into(),
        );
    }
    if content.chars().count() < 60 {
        return Err("网页正文过短或依赖脚本渲染，解析失败".into());
    }
    let max_chars = 14_000;
    let total_chars = content.chars().count();
    let visible: String = content.chars().take(max_chars).collect();
    Ok(truncate(&format!(
        "标题：{}\n地址：{}\n来源类型：{}\n解析字符数：{total_chars}\n\n正文：\n{}{}",
        if title.trim().is_empty() { "未提供标题" } else { title.trim() },
        final_url,
        web_source_kind(&final_url),
        visible,
        if total_chars > max_chars { "\n\n[正文已截断]" } else { "" }
    )))
}

fn tool_write_file(root: &str, args: &mut Value) -> Result<String, String> {
    let path_arg = args.get("path").and_then(Value::as_str).ok_or("缺少 path")?.to_string();
    let path = resolve(root, &path_arg)?;
    let content = args.get("content").and_then(Value::as_str).ok_or("缺少 content")?;
    // 整写覆盖守卫：已存在非空 + 本轮未读 + 未传 overwrite=true → 拒绝。
    crate::agent::check_write_overwrite(root, args)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    // 对齐 Electron 版 writeTextFile：保留现有文件编码，避免 GBK/UTF-16 文件被写成 UTF-8。
    let existing = std::fs::read(&path).ok();
    let encoding = existing
        .as_ref()
        .map(|bytes| crate::files::decode_text_public(bytes).1.to_string());
    let bytes = crate::files::encode_text_public(content, encoding.as_deref());
    std::fs::write(&path, &bytes).map_err(|error| error.to_string())?;
    // 实时补丁快照（对齐 applyTextPreview 的 file_change 事件）：写前内容存进 args，
    // 由 execute_tool_with_web 执行后统一发射。
    if let Some(object) = args.as_object_mut() {
        object.insert(
            "__before".into(),
            json!(existing
                .as_ref()
                .map(|value| crate::files::decode_text_public(value).0)
                .unwrap_or_default()),
        );
        object.insert("__beforeExists".into(), json!(existing.is_some()));
    }
    Ok(format!("已写入 {}（{} 字节）", relative(root, &path), bytes.len()))
}

// ── edit_file：Zed 风格文本编辑原语（对齐 Electron 版 text-edits.ts）──────────

/// read_file 每行带 `N | ` 前缀；模型照抄时常常连行号一起复制。
fn strip_read_line_prefix(line: &str) -> String {
    let trimmed = line.trim_start_matches([' ', '\t']);
    let digits_end = trimmed.find(|c: char| !c.is_ascii_digit()).unwrap_or(trimmed.len());
    if digits_end > 0 {
        let rest = &trimmed[digits_end..];
        if let Some(after) = rest.strip_prefix(" | ") {
            return after.to_string();
        }
        if let Some(after) = rest.strip_prefix('\t') {
            return after.to_string();
        }
    }
    line.to_string()
}

/// 按目标文件的实际换行风格自适应模型给的片段。
fn adapt_newlines(current: &str, value: &str) -> String {
    if value.contains('\n') && value.contains("\r\n") != current.contains("\r\n") {
        if current.contains("\r\n") {
            value.replace("\r\n", "\n").replace('\n', "\r\n")
        } else {
            value.replace("\r\n", "\n")
        }
    } else {
        value.to_string()
    }
}

fn line_of_offset(current: &str, index: usize) -> usize {
    current[..index].matches('\n').count() + 1
}

/// 全部子串命中的起始行。
fn occurrences(current: &str, needle: &str) -> Vec<usize> {
    let mut lines = Vec::new();
    if needle.is_empty() {
        return lines;
    }
    let mut cursor = 0usize;
    while cursor <= current.len().saturating_sub(needle.len()) {
        let Some(found) = current[cursor..].find(needle) else { break };
        let index = cursor + found;
        lines.push(line_of_offset(current, index));
        cursor = index + needle.len().max(1);
    }
    lines
}

/// 只返回「整行对齐」的命中：片段要么占满整行，要么从行首延伸到行尾。
fn aligned_occurrences(current: &str, needle: &str) -> Vec<(usize, usize, usize)> {
    let mut matches = Vec::new();
    if needle.is_empty() {
        return matches;
    }
    let bytes = current.as_bytes();
    let mut cursor = 0usize;
    while cursor <= current.len().saturating_sub(needle.len()) {
        let Some(found) = current[cursor..].find(needle) else { break };
        let index = cursor + found;
        let end = index + needle.len();
        let at_line_start = index == 0 || bytes[index - 1] == b'\n';
        let at_line_end = end >= current.len() || matches!(bytes[end], b'\n' | b'\r');
        if at_line_start && at_line_end {
            matches.push((index, needle.len(), line_of_offset(current, index)));
        }
        cursor = index + needle.len().max(1);
    }
    matches
}

/// 逐行宽松匹配：忽略缩进与行尾空白差异，但要求整行对齐命中。
fn loose_line_matches(current: &str, wanted_lines: &[String]) -> Vec<(usize, usize, usize)> {
    let lines: Vec<&str> = current.split('\n').map(|line| line.trim_end_matches('\r')).collect();
    let mut offsets: Vec<usize> = Vec::new();
    let mut cursor = 0usize;
    for line in &lines {
        offsets.push(cursor);
        cursor += line.len() + 1;
    }
    let normalized: Vec<String> = lines.iter().map(|line| line.trim().to_string()).collect();
    let wanted: Vec<String> = wanted_lines.iter().map(|line| line.trim().to_string()).collect();
    if wanted.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let mut start = 0usize;
    while start + wanted.len() <= lines.len() {
        let hit = (0..wanted.len()).all(|offset| normalized[start + offset] == wanted[offset]);
        if hit {
            let first_line = lines[start];
            let last_line = lines[start + wanted.len() - 1];
            let index = offsets[start] + (first_line.len() - first_line.trim_start().len());
            let end_index = offsets[start + wanted.len() - 1] + last_line.trim_end().len();
            matches.push((index, end_index.saturating_sub(index), start + 1));
        }
        start += 1;
    }
    matches
}

fn ambiguity_error(relative: &str, count: usize, hit_lines: &[usize]) -> String {
    let visible: Vec<String> = hit_lines.iter().take(12).map(|line| line.to_string()).collect();
    let more = if hit_lines.len() > 12 { format!(" 等 {} 处", hit_lines.len()) } else { String::new() };
    format!(
        "old_text 在 {relative} 出现 {count} 次（起始行：{}{more}），无法唯一定位；文件未修改。请多带一行上下上下文使其唯一后重试。",
        visible.join("、")
    )
}

fn no_match_error(relative: &str) -> String {
    [
        format!("old_text 在 {relative} 中匹配失败（出现 0 次），文件未修改。"),
        "请勿原样重试同一参数：先 read_file 重取目标区间，再让 old_text 恰好等于该区间的连续原文（可只取目标行及上下各一行，够唯一即可）。".to_string(),
        "常见原因：原文已被改动、漏抄或多抄了行、行首缩进不同、中文引号与英文引号不同、old_text 携带了 read_file 的行号。".to_string(),
    ]
    .join("\n")
}

/// 定位阶梯：整行对齐 → 普通子串唯一命中 → 忽略缩进的整行宽松匹配；每一步都要求唯一。
fn find_unique_text_match(current: &str, raw_old_text: &str, relative: &str) -> Result<(usize, usize, usize), String> {
    let stripped = raw_old_text.split('\n').map(strip_read_line_prefix).collect::<Vec<_>>().join("\n");
    let mut candidates: Vec<String> = Vec::new();
    for candidate in [
        raw_old_text.to_string(),
        adapt_newlines(current, raw_old_text),
        stripped.clone(),
        adapt_newlines(current, &stripped),
    ] {
        if !candidate.is_empty() && !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    // 第一轮：整行对齐。短片段被其他长行包含时，这里就能唯一定位。
    for candidate in &candidates {
        let aligned = aligned_occurrences(current, candidate);
        if aligned.len() == 1 {
            return Ok(aligned[0]);
        }
        if aligned.len() > 1 {
            let lines: Vec<usize> = aligned.iter().map(|(_, _, line)| *line).collect();
            return Err(ambiguity_error(relative, aligned.len(), &lines));
        }
    }
    // 第二轮：行内片段替换（小说改句、代码改字最常见）。
    for candidate in &candidates {
        let hit_lines = occurrences(current, candidate);
        if hit_lines.len() == 1 {
            let index = current.find(candidate.as_str()).unwrap_or(0);
            return Ok((index, candidate.len(), hit_lines[0]));
        }
        if hit_lines.len() > 1 {
            return Err(ambiguity_error(relative, hit_lines.len(), &hit_lines));
        }
    }
    // 第三轮：宽松整行匹配。
    let wanted: Vec<String> = raw_old_text.split('\n').map(strip_read_line_prefix).collect();
    let loose = loose_line_matches(current, &wanted);
    if loose.len() == 1 {
        return Ok(loose[0]);
    }
    if loose.len() > 1 {
        let lines: Vec<usize> = loose.iter().map(|(_, _, line)| *line).collect();
        return Err(ambiguity_error(relative, loose.len(), &lines));
    }
    Err(no_match_error(relative))
}

/// 单项编辑：空 old_text=追加；空 new_text=删除（整行对齐时连同行换行符一起吃掉）。
fn apply_single_edit(
    content: &mut String,
    collected: &mut Vec<(usize, usize, usize)>,
    old_text: &str,
    new_text: &str,
    relative: &str,
) -> Result<(), String> {
    if old_text.is_empty() && new_text.is_empty() {
        return Err("old_text 与 new_text 同时为空，这一项没有任何可执行的修改".into());
    }
    let newline = if content.contains("\r\n") { "\r\n" } else { "\n" };
    let replacement = if new_text.contains("\r\n") != content.contains("\r\n") {
        new_text.replace("\r\n", "\n").replace('\n', newline)
    } else {
        new_text.to_string()
    };
    // 空 old_text = 追加到文件末尾，省掉「先读最后一行再拼」的多余往返。
    let appending = old_text.is_empty();
    let written_text = if appending && !content.is_empty() && !content.ends_with('\n') {
        format!("{newline}{replacement}")
    } else {
        replacement.clone()
    };
    let (match_index, match_length, matched_line) = if appending {
        let start_line = if content.is_empty() {
            1
        } else {
            content.split('\n').count() + if content.ends_with('\n') { 0 } else { 1 }
        };
        (content.len(), 0, start_line)
    } else {
        let (index, length, line) = find_unique_text_match(content, old_text, relative)?;
        (index, length, line)
    };
    let written = if replacement.is_empty() { 0 } else { replacement.split('\n').count() };
    // 删除整行是最高频的「空 new_text」用法：匹配恰好覆盖整行时连同行换行符一起吃掉。
    let mut final_index = match_index;
    let mut final_length = match_length;
    if replacement.is_empty() && match_length > 0 {
        let bytes = content.as_bytes();
        let mut cursor = match_index;
        while cursor > 0 && matches!(bytes[cursor - 1], b' ' | b'\t') {
            cursor -= 1;
        }
        let starts_at_line_start = cursor == 0 || bytes[cursor - 1] == b'\n';
        let mut tail = match_index + match_length;
        while tail < content.len() && matches!(bytes[tail], b' ' | b'\t') {
            tail += 1;
        }
        let ends_at_line_end = tail >= content.len() || matches!(bytes[tail], b'\n' | b'\r');
        if starts_at_line_start && ends_at_line_end {
            if tail < content.len() {
                // 必须整对吃掉 \r\n，否则 CRLF 文件会残留孤立的半个换行符。
                let break_length = if bytes[tail] == b'\r' && bytes.get(tail + 1) == Some(&b'\n') { 2 } else { 1 };
                final_length = tail + break_length - match_index;
            } else if match_index > 0 {
                let break_length =
                    if match_index >= 2 && bytes[match_index - 1] == b'\n' && bytes[match_index - 2] == b'\r' { 2 } else { 1 };
                final_index -= break_length;
                final_length += break_length;
            }
        }
    }
    *content = format!("{}{}{}", &content[..final_index], written_text, &content[final_index + final_length..]);
    // 后续子项会增删行数，先把已记录的区间映射到最新坐标，再记录本项自身区间
    // （对齐 text-edits.ts remapCollected）。
    let replaced_start = matched_line;
    let replaced_end = if appending {
        matched_line.saturating_sub(1)
    } else {
        matched_line + old_text.split('\n').count().saturating_sub(1)
    };
    // 对齐 text-edits.ts remapCollected：追加不取代任何已有行，空区间参与映射（delta = written）。
    let delta = if appending {
        written as isize
    } else {
        written as isize - (replaced_end.saturating_sub(replaced_start) + 1) as isize
    };
    if delta != 0 {
        for range in collected.iter_mut() {
            if range.0 > replaced_end {
                range.0 = (range.0 as isize + delta).max(1) as usize;
                range.1 = (range.1 as isize + delta).max(range.0 as isize) as usize;
            } else if range.2 > replaced_end {
                range.2 = (range.2 as isize + delta).max(range.0 as isize) as usize;
            }
        }
    }
    collected.push((matched_line, if written > 0 { matched_line + written - 1 } else { matched_line }, written));
    Ok(())
}

/// edit_file：同一文件内按顺序原子执行多处「old_text → new_text」编辑；任一项失败整体不写盘。
fn apply_text_edits(current: &str, args: &Value) -> Result<(String, Vec<(usize, usize, usize)>), String> {
    let relative = args
        .get("path")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("未指定文件")
        .to_string();
    let Some(edits) = args.get("edits").and_then(Value::as_array) else {
        return Err("edit_file 参数错误：edits 必须是非空数组，文件未修改".into());
    };
    if edits.is_empty() {
        return Err("edit_file 参数错误：edits 必须是非空数组，文件未修改".into());
    }
    let mut content = current.to_string();
    let mut collected: Vec<(usize, usize, usize)> = Vec::new();
    for (index, raw) in edits.iter().enumerate() {
        let Some(item) = raw.as_object() else {
            return Err(format!(
                "edit_file 第 {} 项必须是 {{\"old_text\":...,\"new_text\":...}} 对象，文件未修改",
                index + 1
            ));
        };
        let text_of = |keys: &[&str]| -> String {
            keys.iter()
                .find_map(|key| item.get(*key).and_then(Value::as_str))
                .unwrap_or_default()
                .to_string()
        };
        let old_text = text_of(&["old_text", "oldText", "search"]);
        let new_text = text_of(&["new_text", "newText", "replacement", "content"]);
        if let Err(error) = apply_single_edit(&mut content, &mut collected, &old_text, &new_text, &relative) {
            return Err(format!(
                "edit_file 第 {}/{}) 项失败：{error}（所有编辑均未写盘）",
                index + 1,
                edits.len()
            ));
        }
    }
    Ok((content, collected))
}

/// 把写类工具实际改动的行区间格式化为可读短标签（对齐 formatEditRanges）。
fn format_edit_ranges(ranges: &[(usize, usize, usize)]) -> String {
    let visible: Vec<String> = ranges
        .iter()
        .take(6)
        .map(|(start, end, _)| {
            if *end > *start {
                format!("{start}-{end}")
            } else {
                start.to_string()
            }
        })
        .collect();
    if visible.is_empty() {
        return String::new();
    }
    let more = if ranges.len() > 6 { format!(" 等 {} 段", ranges.len()) } else { String::new() };
    format!("{}{more}", visible.join("、"))
}

fn tool_edit_file(root: &str, args: &mut Value) -> Result<String, String> {
    let path = resolve(root, args.get("path").and_then(Value::as_str).ok_or("缺少 path")?)?;
    let bytes = std::fs::read(&path).map_err(|error| format!("{}：{error}", path.display()))?;
    let (current, encoding) = crate::files::decode_text_public(&bytes);
    // 实时补丁快照（对齐 applyTextPreview 的 file_change 事件）。
    if let Some(object) = args.as_object_mut() {
        object.insert("__before".into(), json!(current.clone()));
        object.insert("__beforeExists".into(), json!(true));
    }
    let (updated, ranges) = apply_text_edits(&current, args)?;
    // 保留现有文件编码（对齐 writeTextFile）。
    let written = crate::files::encode_text_public(&updated, Some(encoding));
    std::fs::write(&path, &written).map_err(|error| error.to_string())?;
    let relative = relative(root, &path);
    let count = args.get("edits").and_then(Value::as_array).map(Vec::len).unwrap_or(0);
    let label = format_edit_ranges(&ranges);
    if label.is_empty() {
        Ok(format!("edit_file 已在 {relative} 按顺序应用 {count} 处编辑"))
    } else {
        Ok(format!("edit_file 已在 {relative} 按顺序应用 {count} 处编辑（改动行 {label}）"))
    }
}

/// 弱模型参数别名归一（对齐 Electron 版 tool-validation.ts）。
fn normalize_tool_args(name: &str, args: &Value) -> Value {
    let Some(object) = args.as_object().cloned() else { return args.clone() };
    let mut next = object;
    // path 别名：file_path/filepath/file/relative_path/filename → path。
    let has_path = next
        .get("path")
        .and_then(Value::as_str)
        .map(|value| !value.trim().is_empty())
        .unwrap_or(false);
    if !has_path && matches!(name, "read_file" | "write_file" | "edit_file" | "list_directory" | "find_path") {
        for alias in ["file_path", "filepath", "file", "relative_path", "filename"] {
            if let Some(value) = next
                .get(alias)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                next.insert("path".into(), json!(value));
                next.remove(alias);
                break;
            }
        }
    }
    // grep 入参名归一：query → pattern；regex 字符串 → pattern + 按元字符推断开关；
    // path → include_pattern（对齐 tool-validation.ts normalizeGrepPatternArgument）。
    if name == "grep" {
        if next.get("include_pattern").and_then(Value::as_str).map(str::trim).filter(|value| !value.is_empty()).is_none() {
            if let Some(scope) = next
                .get("path")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                next.insert("include_pattern".into(), json!(scope));
                next.remove("path");
            }
        }
        let has_pattern = next
            .get("pattern")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        if !has_pattern {
            if let Some(pattern) = next
                .get("regex")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                let is_regex = regex::Regex::new(r"\\[swWdDbB]|\(\?|[.{[*+]|\|\||\)\)")
                    .map(|regex| regex.is_match(pattern))
                    .unwrap_or(false);
                next.insert("pattern".into(), json!(pattern));
                next.insert("regex".into(), json!(is_regex));
            } else if let Some(pattern) = next
                .get("query")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                next.insert("pattern".into(), json!(pattern));
                next.remove("query");
            }
        }
    }
    // find_path 入参名归一：glob → pattern（Zed 风旧参数名）。
    if name == "find_path" {
        let has_pattern = next
            .get("pattern")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        if !has_pattern {
            if let Some(glob) = next
                .get("glob")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                next.insert("pattern".into(), json!(glob));
                next.remove("glob");
            }
        }
    }
    // terminal 入参名归一：cwd → cd（对齐 agent.ts legacyToolNameHints）。
    if name == "terminal" {
        let has_cd = next
            .get("cd")
            .and_then(Value::as_str)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
        if !has_cd {
            if let Some(cwd) = next
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                next.insert("cd".into(), json!(cwd));
                next.remove("cwd");
            }
        }
    }
    Value::Object(next)
}

/// 参数稳定序列化（键排序），供去重与跨轮签名比对（对齐 tool-call-dedupe.ts stableValue）。
fn stable_value(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(stable_value).collect::<Vec<_>>().join(",")),
        Value::Object(object) => {
            let mut entries: Vec<(&String, &Value)> = object.iter().collect();
            entries.sort_by(|left, right| left.0.cmp(right.0));
            format!(
                "{{{}}}",
                entries
                    .iter()
                    .map(|(key, nested)| format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_else(|_| format!("\"{key}\"")),
                        stable_value(nested)
                    ))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
        other => other.to_string(),
    }
}

/// 跨轮工具调用签名：一组调用按 name + 参数稳定序列化拼接。
pub fn tool_call_loop_signature(calls: &[Value]) -> String {
    calls
        .iter()
        .map(|call| {
            format!(
                "{}\u{0}{}",
                call.get("name").and_then(Value::as_str).unwrap_or_default(),
                stable_value(call.get("arguments").unwrap_or(&Value::Null))
            )
        })
        .collect::<Vec<_>>()
        .join("\u{1}")
}

/// 同一轮内逐字相同的工具调用只保留第一项。
pub fn dedupe_tool_calls(calls: Vec<Value>) -> Vec<Value> {
    let mut seen = std::collections::HashSet::new();
    calls
        .into_iter()
        .filter(|call| {
            // 空名调用无法分发（兜底「未知工具」）且会被严格服务端拒绝，直接剔除。
            let call_name = call.get("name").and_then(Value::as_str).unwrap_or_default();
            if call_name.trim().is_empty() {
                return false;
            }
            let signature = format!(
                "{}\u{0}{}",
                call.get("name").and_then(Value::as_str).unwrap_or_default(),
                stable_value(call.get("arguments").unwrap_or(&Value::Null))
            );
            seen.insert(signature)
        })
        .collect()
}

/// Skill 点名提醒块（对齐 Electron 版 skill-reminder.ts）：只列名称与说明，钉到请求末尾拉回注意力。
pub fn skill_reminder_block(skills: &Value) -> Option<String> {
    let lines: Vec<String> = skills
        .as_array()?
        .iter()
        .filter(|skill| skill.get("enabled").and_then(Value::as_bool).unwrap_or(true))
        .filter_map(|skill| {
            let name = skill.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            let description = skill.get("description").and_then(Value::as_str).unwrap_or("").trim();
            Some(format!(
                "- {name}：{}",
                if description.is_empty() { "见系统提示中的技能全文" } else { description }
            ))
        })
        .collect();
    if lines.is_empty() {
        return None;
    }
    Some(format!(
        "\n\n<active_skills>\n必须遵守系统提示中以下 {} 个技能（<skill> 块）的全文要求，逐条对照执行，结束前自检是否违反：\n{}\n</active_skills>",
        lines.len(),
        lines.join("\n")
    ))
}

/// 实时文件补丁（对齐 Electron 版 file-patch.ts createLiveFilePatch）：
/// 前后缀对齐求最小差异区间，供渲染层做行内 diff 展示。
pub fn create_live_file_patch(change: &Value) -> Value {
    let path = change.get("path").and_then(Value::as_str).unwrap_or_default();
    let before = change.get("before").and_then(Value::as_str).unwrap_or_default();
    let after = change.get("after").and_then(Value::as_str).unwrap_or_default();
    let before_exists = change.get("beforeExists").and_then(Value::as_bool).unwrap_or(true);
    let after_exists = change.get("afterExists").and_then(Value::as_bool).unwrap_or(true);
    if !after_exists {
        return json!({
            "path": path,
            "startOffset": 0,
            "endOffset": before.chars().count(),
            "text": "",
            "beforeLength": before.chars().count(),
            "beforeExists": before_exists,
            "afterExists": false
        });
    }
    if !before_exists {
        return json!({
            "path": path,
            "startOffset": 0,
            "endOffset": 0,
            "text": after,
            "beforeLength": 0,
            "beforeExists": false,
            "afterExists": true
        });
    }
    let before_chars: Vec<char> = before.chars().collect();
    let after_chars: Vec<char> = after.chars().collect();
    let maximum_prefix = before_chars.len().min(after_chars.len());
    let mut prefix = 0usize;
    while prefix < maximum_prefix && before_chars[prefix] == after_chars[prefix] {
        prefix += 1;
    }
    let maximum_suffix = (before_chars.len() - prefix).min(after_chars.len() - prefix);
    let mut suffix = 0usize;
    while suffix < maximum_suffix
        && before_chars[before_chars.len() - 1 - suffix] == after_chars[after_chars.len() - 1 - suffix]
    {
        suffix += 1;
    }
    json!({
        "path": path,
        "startOffset": prefix,
        "endOffset": before_chars.len() - suffix,
        "text": after_chars[prefix..after_chars.len() - suffix].iter().collect::<String>(),
        "beforeLength": before_chars.len(),
        "beforeExists": true,
        "afterExists": true
    })
}

/// diagnostics 工具（对齐 ts-diagnostics.ts collectWorkspaceDiagnostics）：
/// Tauri 版用工作区本地 typescript 的 tsc 子进程代替常驻 LanguageService，
/// 语义一致：无 path 返回项目级错误/警告摘要，有 path 返回单文件逐条诊断。
const DIAGNOSTIC_EXTENSIONS: [&str; 8] = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

fn resolve_typescript_cli(root: &Path) -> Option<PathBuf> {
    let local = root.join("node_modules").join("typescript").join("bin").join("tsc");
    if local.is_file() {
        return Some(local);
    }
    // 向上逐级找 node_modules（monorepo 子目录场景）。
    let mut current = Some(root);
    while let Some(directory) = current {
        let candidate = directory.join("node_modules").join("typescript").join("bin").join("tsc");
        if candidate.is_file() {
            return Some(candidate);
        }
        current = directory.parent();
    }
    None
}

async fn tool_diagnostics(root: &str, relative_path: &str) -> Result<String, String> {
    let root_path = PathBuf::from(root);
    let Some(cli) = resolve_typescript_cli(&root_path) else {
        return Ok(serde_json::to_string_pretty(&json!({
            "error": "typescript 依赖不可用，无法初始化诊断服务；请改用 terminal 运行项目的构建或测试命令。"
        }))
        .unwrap_or_default());
    };
    let mut command = tokio::process::Command::new("node");
    #[cfg(windows)]
    crate::commands::no_console_window(&mut command);
    command.arg(&cli).arg("--pretty").arg("false").current_dir(&root_path);
    if !relative_path.is_empty() {
        // 单文件诊断：路径不得越出工作区（对齐 resolveSecurelyInWorkspace）。
        let absolute = resolve(root, relative_path)?;
        if absolute != root_path && !absolute.starts_with(&root_path) {
            return Ok(serde_json::to_string_pretty(&json!({ "error": format!("诊断路径越出当前工作区：{relative_path}") })).unwrap_or_default());
        }
        let extension = absolute.extension().map(|value| value.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !DIAGNOSTIC_EXTENSIONS.contains(&extension.as_str()) {
            return Ok(serde_json::to_string_pretty(&json!({ "error": format!("diagnostics 目前只支持 TS/JS 文件（{} 类扩展名），其它语言请用构建或测试命令检查。", DIAGNOSTIC_EXTENSIONS.len()) })).unwrap_or_default());
        }
        if !absolute.is_file() {
            return Ok(serde_json::to_string_pretty(&json!({ "error": format!("文件不存在：{relative_path}") })).unwrap_or_default());
        }
        command.arg(relative_path);
    }
    // tsc 有诊断时退出码非 0，属正常情况；只有拉不起来才算失败。
    let Ok(output) = command.output().await else {
        return Ok(serde_json::to_string_pretty(&json!({ "error": "诊断服务启动失败：无法运行 node + tsc，请改用 terminal 运行项目的构建或测试命令。" })).unwrap_or_default());
    };
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let combined = format!("{stdout}{stderr}");
    // tsc 人读格式：file(line,col): error TSxxxx: message
    let line_pattern = regex::Regex::new(r"^(.+?)\((\d+),(\d+)\):\s+(error|warning|message)\s+(TS\d+):\s*(.*)$").unwrap();
    let mut entries: Vec<Value> = Vec::new();
    for line in combined.lines() {
        if let Some(captures) = line_pattern.captures(line.trim()) {
            entries.push(json!({
                "file": captures[1],
                "line": captures[2].parse::<u64>().ok(),
                "column": captures[3].parse::<u64>().ok(),
                "severity": if captures.get(4).map(|value| value.as_str()) == Some("warning") { "warning" } else { "error" },
                "code": captures[5].trim_start_matches("TS"),
                "message": captures[6]
            }));
        }
    }
    if !relative_path.is_empty() {
        let total = entries.len();
        return Ok(serde_json::to_string_pretty(&json!({
            "path": relative_path,
            "status": if total > 0 { "issues" } else { "clean" },
            "total": total,
            "diagnostics": entries.iter().take(100).cloned().collect::<Vec<_>>()
        }))
        .unwrap_or_default());
    }
    // 项目级摘要：按文件聚合错误/警告计数。
    let mut per_file: Vec<(String, usize, usize, Option<String>)> = Vec::new();
    for entry in &entries {
        let file = entry.get("file").and_then(Value::as_str).unwrap_or_default().to_string();
        let is_error = entry.get("severity").and_then(Value::as_str) == Some("error");
        match per_file.iter_mut().find(|(cached, _, _, _)| *cached == file) {
            Some((_, errors, warnings, sample)) => {
                if is_error { *errors += 1 } else { *warnings += 1 }
                if sample.is_none() && entry.get("line").is_some() {
                    *sample = Some(format!("{}: {}", entry.get("line").and_then(Value::as_u64).unwrap_or(0), entry.get("message").and_then(Value::as_str).unwrap_or_default()));
                }
            }
            None => per_file.push((file, if is_error { 1 } else { 0 }, if is_error { 0 } else { 1 }, Some(format!("{}: {}", entry.get("line").and_then(Value::as_u64).unwrap_or(0), entry.get("message").and_then(Value::as_str).unwrap_or_default())))),
        }
    }
    per_file.sort_by(|left, right| right.1.cmp(&left.1).then_with(|| right.2.cmp(&left.2)));
    let total_errors: usize = per_file.iter().map(|(_, errors, _, _)| errors).sum();
    let total_warnings: usize = per_file.iter().map(|(_, _, warnings, _)| warnings).sum();
    Ok(serde_json::to_string_pretty(&json!({
        "scope": "project",
        "totalErrors": total_errors,
        "totalWarnings": total_warnings,
        "errorFiles": per_file.iter().filter(|(_, errors, _, _)| *errors > 0).count(),
        "warningFiles": per_file.iter().filter(|(_, errors, _, _)| *errors == 0).count(),
        "files": per_file.iter().take(40).map(|(file, errors, warnings, sample)| json!({ "file": file, "errors": errors, "warnings": warnings, "sample": sample })).collect::<Vec<_>>(),
        "truncated": per_file.len() > 40,
        "hint": "用 path 参数调用本工具可查看单个文件的逐条诊断。"
    }))
    .unwrap_or_default())
}

/// 带会话历史归档的完整执行（对齐 agent.ts readLocalSourceContent）：
/// read_file 的 @history/ 虚拟路径从归档取文，其余行为与 execute_tool_with_web 一致。
pub async fn execute_tool_with_sources(
    root: &str,
    name: &str,
    args: &Value,
    allowed_hosts: &[String],
    history_archive: &[Value],
    terminal_shell: &str,
) -> Result<String, String> {
    let mut args = normalize_tool_args(name, args);
    // 旧工具名兼容（对齐 agent.ts legacyToolNameHints + text-edits.ts legacyWriteToolCall）：
    // 历史会话里沿用旧名的模型不白白浪费一轮纠错。
    let name: &str = match name {
        "create_file" => "write_file",
        "replace_lines" | "insert_lines" | "multi_edit" => "edit_file",
        "run_command" => "terminal",
        "fetch_webpage" => "fetch",
        "list_files" => "list_directory",
        other => other,
    };
    // 旧行号工具：按当前文件内容确定性转成 write_file / edit_file 调用。
    if matches!(name, "replace_lines" | "insert_lines" | "multi_edit") {
        let converted = legacy_write_tool_call(root, name, &args)?;
        args = converted.1;
    }
    // @history/ 虚拟路径：从会话历史归档取文（对齐 readLocalSourceContent）。
    if name == "read_file" {
        if let Some(source) = args.get("path").and_then(Value::as_str).map(str::trim) {
            if source.starts_with("@history/") && !history_archive.is_empty() {
                return crate::agent::read_local_source_content(root, history_archive, source);
            }
        }
    }
    match name {
        // read_file/grep 已不在任何档位工具面（terminal-only 定案），分支保留
        // 兼容旧会话重放；常量即原设置缺省值（0 = 不扩展、1 行上下文）。
        "read_file" => tool_read_file(root, &args, 0),
        "list_directory" => tool_list_directory(root, &args),
        "find_path" => tool_find_path(root, &args),
        "grep" => tool_grep(root, &args, 1).await,
        "terminal" => tool_terminal(root, &args, terminal_shell).await,
        "search_web" => {
            let query = args.get("query").and_then(Value::as_str).unwrap_or_default();
            let max_results = args.get("max_results").and_then(Value::as_u64).unwrap_or(6);
            let mode = args.get("mode").and_then(Value::as_str);
            crate::web_tools::search_public_web(query, max_results, allowed_hosts, mode).await
        }
        "fetch" => {
            let url = args.get("url").and_then(Value::as_str).ok_or("缺少 url")?;
            crate::web_tools::fetch_webpage_evidence(url, allowed_hosts).await
        }
        "write_file" | "edit_file" => {
            // 写类工具：执行后发 file_change 实时补丁事件（对齐 agent.ts applyTextPreview）。
            let mut write_args = args.clone();
            let output = if name == "write_file" {
                tool_write_file(root, &mut write_args)
            } else {
                tool_edit_file(root, &mut write_args)
            };
            if output.is_ok() {
                if let Some(path) = write_args.get("path").and_then(Value::as_str) {
                    let change = json!({
                        "path": relative(root, &resolve(root, path).unwrap_or_else(|_| PathBuf::from(path))),
                        "before": write_args.get("__before").and_then(Value::as_str).unwrap_or_default(),
                        "after": std::fs::read_to_string(resolve(root, path).unwrap_or_else(|_| PathBuf::from(path))).unwrap_or_default(),
                        "beforeExists": write_args.get("__beforeExists").and_then(Value::as_bool).unwrap_or(true),
                        "afterExists": true
                    });
                    crate::agent::emit_file_change(root, &change);
                }
            }
            output
        }
        "diagnostics" => {
            let relative = args.get("path").and_then(Value::as_str).unwrap_or_default().trim();
            tool_diagnostics(root, relative).await
        }
        other => Err(format!("未知工具：{other}")),
    }
}

/// 旧行号工具的确定性兼容层（对齐 text-edits.ts legacyWriteToolCall）。
fn legacy_write_tool_call(root: &str, name: &str, args: &Value) -> Result<(&'static str, Value), String> {
    let relative = args.get("path").and_then(Value::as_str).unwrap_or_default().trim().to_string();
    let path = resolve(root, &relative)?;
    let current = std::fs::read(&path)
        .ok()
        .map(|bytes| crate::files::decode_text_public(&bytes).0)
        .unwrap_or_default();
    let lines: Vec<&str> = if current.is_empty() {
        Vec::new()
    } else {
        current.split('\n').map(|line| line.trim_end_matches('\r')).collect()
    };
    let text_of = |value: Option<&Value>| -> String {
        value.and_then(Value::as_str).unwrap_or_default().to_string()
    };
    let slice_lines = |start: i64, end: i64| -> Option<String> {
        if start < 1 || end < start || (end as usize) > lines.len() {
            return None;
        }
        Some(lines[(start - 1) as usize..end as usize].join("\n"))
    };
    let legacy_insert_edit = |placement: &str, reference_line: i64, content: &str| -> Option<Value> {
        if content.is_empty() {
            return None;
        }
        if lines.is_empty() {
            return Some(json!({ "old_text": "", "new_text": content }));
        }
        if placement == "file_start" || (placement.is_empty() && reference_line == 0) {
            return Some(json!({ "old_text": lines[0], "new_text": format!("{content}\n{}", lines[0]) }));
        }
        let anchor = if placement == "file_end" { lines.len() as i64 } else { reference_line };
        let anchor_text = slice_lines(anchor, anchor)?;
        Some(if placement == "before_line" {
            json!({ "old_text": anchor_text, "new_text": format!("{content}\n{anchor_text}") })
        } else {
            json!({ "old_text": anchor_text, "new_text": format!("{anchor_text}\n{content}") })
        })
    };
    match name {
        "replace_lines" => {
            let start = args.get("start_line").and_then(Value::as_i64).unwrap_or(0);
            let end = args.get("end_line").and_then(Value::as_i64).unwrap_or(0);
            let old_text = slice_lines(start, end).ok_or(format!("replace_lines 行号区间无效：{start}-{end}"))?;
            Ok((
                "edit_file",
                json!({ "path": args.get("path"), "edits": [{ "old_text": old_text, "new_text": text_of(args.get("content")) }] }),
            ))
        }
        "insert_lines" => {
            let placement = text_of(args.get("placement"));
            let reference_line = args.get("reference_line").and_then(Value::as_i64).unwrap_or(0);
            let edit = legacy_insert_edit(&placement, reference_line, &text_of(args.get("content")))
                .ok_or("insert_lines 参数无效（锚点行越界或内容为空）".to_string())?;
            Ok(("edit_file", json!({ "path": args.get("path"), "edits": [edit] })))
        }
        _ => {
            // multi_edit
            let items = args.get("edits").and_then(Value::as_array).cloned().unwrap_or_default();
            let mut edits: Vec<Value> = Vec::new();
            for raw in &items {
                let item = raw.as_object().ok_or("multi_edit 子项必须是对象".to_string())?;
                let operation = item.get("operation").and_then(Value::as_str).unwrap_or("replace_lines").trim();
                if operation == "replace_text" {
                    edits.push(json!({ "old_text": text_of(item.get("search")), "new_text": text_of(item.get("replacement")) }));
                    continue;
                }
                if operation == "insert" {
                    let edit = legacy_insert_edit(
                        item.get("placement").and_then(Value::as_str).unwrap_or(""),
                        item.get("reference_line").and_then(Value::as_i64).unwrap_or(0),
                        &text_of(item.get("content")),
                    )
                    .ok_or("multi_edit 的 insert 子项锚点行越界或内容为空".to_string())?;
                    edits.push(edit);
                    continue;
                }
                if operation != "replace_lines" {
                    return Err(format!("multi_edit 未知 operation：{operation}"));
                }
                let old_text = slice_lines(
                    item.get("start_line").and_then(Value::as_i64).unwrap_or(0),
                    item.get("end_line").and_then(Value::as_i64).unwrap_or(0),
                )
                .ok_or("multi_edit 的 replace_lines 子项行号区间无效".to_string())?;
                edits.push(json!({ "old_text": old_text, "new_text": text_of(item.get("content")) }));
            }
            if edits.is_empty() {
                return Err("multi_edit 没有可执行的编辑子项".into());
            }
            Ok(("edit_file", json!({ "path": args.get("path"), "edits": edits })))
        }
    }
}

/// 按权限模式裁剪工具名清单（2026-12-27 定案：smart 与 root 共用同一工具面——
/// terminal-only；read/grep/write/edit/find/list 等自定义文件工具两档都不传给
/// AI，读、写、检索全部由模型用 terminal 完成（cat/type/rg/dir/重定向），
/// 顺带消灭 grep 锁工作区根的跨项目盲区——用户「不需要保留grep那些自定义
/// 的工具了」）。两档唯一差别是审批策略（agent.rs 消费）：smart = 模型自己
/// 用 confirm_with_user 判断；root = 免审批。未知/旧值落同一面。
/// generate_image/update_tasks 由调用方恒追加，MCP 工具另行追加。
pub fn tools_for_permission(_mode: &str) -> Vec<&'static str> {
    vec!["terminal", "search_web", "fetch", "diagnostics"]
}

/// 写类工具（审批侧兜底判定：未知/旧值落写类必审批；terminal 属写类）。
pub fn is_write_tool(name: &str) -> bool {
    matches!(name, "write_file" | "edit_file" | "terminal")
}

#[cfg(test)]
mod permission_tier_tests {
    use super::tools_for_permission;

    #[test]
    fn both_tiers_are_terminal_only() {
        // 2026-12-27 定案：smart 与 root 共用同一工具面——terminal-only，
        // 自定义文件工具两档都不传；两档唯一差别是审批策略。
        let expected: Vec<&str> = vec!["terminal", "search_web", "fetch", "diagnostics"];
        assert_eq!(tools_for_permission("smart"), expected);
        assert_eq!(tools_for_permission("root"), expected);
        assert_eq!(tools_for_permission("manual"), expected); // 旧值落同一面
    }
}