// 一次性命令执行与代码运行：对齐 Electron 版 command:run / code:run。
// 控制台输出逐行解码（UTF-8 严格 → GB18030 回退）并剥离 ANSI 转义与控制符，
// 对齐 Electron 版 terminal-encoding.ts 的 TerminalOutputDecoder + sanitizeTerminalText。
use std::process::Stdio;
use std::sync::OnceLock;

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::state::{emit_event, AppState};

static ANSI_PATTERN: OnceLock<regex::Regex> = OnceLock::new();
static CONTROL_PATTERN: OnceLock<regex::Regex> = OnceLock::new();

fn ansi_pattern() -> &'static regex::Regex {
    ANSI_PATTERN.get_or_init(|| {
        regex::Regex::new(r"\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]{0,4096}(?:\u0007|\u001b\\)|[PX^_][^\u001b]{0,4096}\u001b\\|[@-Z\\-_])").unwrap()
    })
}

fn control_pattern() -> &'static regex::Regex {
    CONTROL_PATTERN.get_or_init(|| {
        regex::Regex::new(r"[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]").unwrap()
    })
}

/// 把一段控制台文本收拾成可读纯文本：统一换行、去 ANSI 转义、去控制符。
pub fn sanitize_console_text(value: &str) -> String {
    let unified = value.replace("\r\n", "\n");
    let stripped = ansi_pattern().replace_all(&unified, "");
    control_pattern().replace_all(&stripped, "").into_owned()
}

/// 逐行解码一段字节流（含换行符）：严格 UTF-8 优先，失败回退 GB18030。
fn decode_console_bytes(bytes: &[u8]) -> String {
    let (text, _) = crate::files::decode_text_public(bytes);
    sanitize_console_text(&text)
}

/// 从 web_tools 最近一次解析的系统代理路径里抠出代理地址（对齐 commandEnvironment
/// 的 resolveProxy）：取第一个 http(s):// 开头的 token。
pub fn command_proxy_url() -> Option<String> {
    let route = crate::web_tools::resolved_proxy();
    if route.contains("系统直连") || route == "尚未解析系统代理" {
        return None;
    }
    for segment in route.split(';') {
        for token in segment.split_whitespace() {
            if token.starts_with("http://") || token.starts_with("https://") {
                let address = token.trim_end_matches(['/', ',']);
                if !address.is_empty() {
                    return Some(address.to_string());
                }
            }
        }
    }
    None
}

/// 命令环境（对齐 web-tools.ts commandEnvironment）：Python 不缓冲；
/// 无显式代理变量时用系统代理解析结果兜底。
pub fn apply_command_environment(command: &mut tokio::process::Command) {
    command.env("PYTHONUNBUFFERED", "1");
    let has_proxy = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
        .iter()
        .any(|key| std::env::var(key).map(|value| !value.trim().is_empty()).unwrap_or(false));
    if has_proxy {
        return;
    }
    if let Some(proxy_url) = command_proxy_url() {
        for key in ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] {
            command.env(key, &proxy_url);
        }
    }
}

/// CREATE_NO_WINDOW (0x08000000)：控制台子进程在 Windows 不闪黑窗。
/// Tauri 主进程是 GUI 程序（无自己的控制台），不加此标志时每次 spawn
/// cmd/node 等控制台程序都会短暂弹出一个控制台窗口再消失。
#[cfg(windows)]
pub fn no_console_window(builder: &mut tokio::process::Command) {
    builder.creation_flags(0x08000000);
}

#[cfg(windows)]
pub fn no_console_window_std(builder: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    builder.creation_flags(0x08000000);
}

/// Windows 下用 cmd /C 执行命令串，与 Electron 版 shellEnvironment 行为一致。
fn spawn_command(command: &str, cwd: &str) -> Result<tokio::process::Child, String> {
    #[cfg(windows)]
    let mut builder = tokio::process::Command::new("cmd");
    #[cfg(not(windows))]
    let mut builder = tokio::process::Command::new("sh");
    #[cfg(windows)]
    {
        builder.arg("/C").arg(command);
    }
    #[cfg(not(windows))]
    {
        builder.arg("-c").arg(command);
    }
    #[cfg(windows)]
    no_console_window(&mut builder);
    builder
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (key, value) in std::env::vars() {
        builder.env(key, value);
    }
    apply_command_environment(&mut builder);
    builder.spawn().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn command_run(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    request: Value,
) -> Result<bool, String> {
    let id = request.get("id").and_then(|value| value.as_str()).ok_or("命令缺少 id")?;
    let command = request.get("command").and_then(|value| value.as_str()).unwrap_or_default();
    let cwd = request.get("cwd").and_then(|value| value.as_str()).unwrap_or(".").to_string();

    let mut child = spawn_command(command, &cwd)?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let id_owned = id.to_string();

    // 逐行读原始字节再解码：cmd.exe 的 GBK 输出与 node 系工具的 UTF-8 输出
    // 混在同一条流里时，整条流一次性解码必然牺牲一边。
    if let Some(stdout) = stdout {
        let app_clone = app.clone();
        let id_clone = id_owned.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut reader = BufReader::new(stdout);
            let mut buffer: Vec<u8> = Vec::new();
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer).await {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
                let text = decode_console_bytes(&buffer);
                emit_event(
                    &app_clone,
                    "command:event",
                    json!({ "id": id_clone, "type": "stdout", "content": text }),
                );
            }
        });
    }
    // 退出上报用的 app 克隆：stderr 闭包会 move 掉 app。
    let app_for_exit = app.clone();
    if let Some(stderr) = stderr {
        tokio::spawn(async move {
            use tokio::io::{AsyncBufReadExt, BufReader};
            let mut reader = BufReader::new(stderr);
            let mut buffer: Vec<u8> = Vec::new();
            loop {
                buffer.clear();
                match reader.read_until(b'\n', &mut buffer).await {
                    Ok(0) => break,
                    Ok(_) => {}
                    Err(_) => break,
                }
                let text = decode_console_bytes(&buffer);
                emit_event(
                    &app,
                    "command:event",
                    json!({ "id": id_owned, "type": "stderr", "content": text }),
                );
            }
        });
    }

    state
        .commands
        .lock()
        .unwrap()
        .insert(id.to_string(), std::sync::Arc::new(std::sync::Mutex::new(Some(child))));

    // 等待退出并上报：把 Child 从表中取出后独占 wait，避免跨 await 持锁。
    let id_for_wait = id.to_string();
    let commands = state.commands.clone();
    tokio::spawn(async move {
        let taken = commands
            .lock()
            .unwrap()
            .get_mut(&id_for_wait)
            .and_then(|slot| slot.lock().ok().and_then(|mut child| child.take()));
        let code = match taken {
            Some(mut child) => child.wait().await.ok().and_then(|status| status.code()).unwrap_or(-1),
            None => -1,
        };
        emit_event(
            &app_for_exit,
            "command:event",
            json!({ "id": id_for_wait, "type": "exit", "content": format!("\n进程结束，退出码 {code}\n") }),
        );
        commands.lock().unwrap().remove(&id_for_wait);
    });

    Ok(true)
}

#[tauri::command]
pub fn command_stop(state: tauri::State<AppState>, id: String) -> Result<bool, String> {
    if let Some(slot) = state.commands.lock().unwrap().get(&id) {
        if let Ok(mut guard) = slot.lock() {
            if let Some(child) = guard.as_mut() {
                let _ = child.start_kill();
            }
        }
    }
    Ok(true)
}

/// 读尽一个管道并解码（上限 2MB，与 Electron 版一致）。
async fn read_all_decoded<R>(reader: R) -> String
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::{AsyncBufReadExt, BufReader};
    let mut reader = BufReader::new(reader);
    let mut output = String::new();
    let mut buffer: Vec<u8> = Vec::new();
    loop {
        if output.len() >= 2 * 1024 * 1024 {
            break;
        }
        buffer.clear();
        match reader.read_until(b'\n', &mut buffer).await {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => break,
        }
        output.push_str(&decode_console_bytes(&buffer));
    }
    output.chars().take(2 * 1024 * 1024).collect()
}

/// 代码运行：按语言选择解释器，代码经 stdin 喂入，超时 20 秒。
/// 对齐 Electron 版 code:run 的 runners 表与 stdio 管道行为。
#[tauri::command]
pub async fn code_run(request: Value) -> Result<Value, String> {
    let language = request
        .get("language")
        .and_then(|value| value.as_str())
        .unwrap_or("")
        .to_lowercase();
    let code = request.get("code").and_then(|value| value.as_str()).unwrap_or_default();
    let cwd = request.get("cwd").and_then(|value| value.as_str()).unwrap_or("").to_string();
    if code.chars().count() > 200_000 {
        return Err("代码块超过 200000 字符，已拒绝运行".into());
    }

    let (program, args, suffix): (&str, Vec<&str>, &str) = match language.as_str() {
        "python" | "py" => ("python", vec!["-"], ""),
        "node" | "javascript" | "js" => ("node", vec!["-"], ""),
        "powershell" | "ps1" => (
            "powershell.exe",
            vec!["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
            "",
        ),
        "shell" | "cmd" | "bat" => ("cmd.exe", vec!["/D", "/Q"], "\r\nexit\r\n"),
        "bash" | "sh" => ("bash", vec!["-s"], ""),
        other => {
            return Ok(json!({
                "stdout": "",
                "stderr": format!("暂不支持直接运行语言：{other}"),
                "exitCode": -1,
                "timedOut": false
            }))
        }
    };

    let working_dir = if cwd.is_empty() {
        std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into())
    } else {
        cwd
    };
    let mut builder = tokio::process::Command::new(program);
    builder
        .args(&args)
        .current_dir(&working_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    no_console_window(&mut builder);
    let mut child = builder.spawn().map_err(|error| error.to_string())?;

    // 代码经 stdin 喂入后关闭写端（与 Electron 版 child.stdin.end(code + suffix) 一致）。
    if let Some(mut stdin) = child.stdin.take() {
        let payload = format!("{code}{suffix}");
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(payload.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }

    let stdout_reader = child.stdout.take().expect("stdout 已管道化");
    let stderr_reader = child.stderr.take().expect("stderr 已管道化");

    let run = async {
        let (stdout_text, stderr_text) = tokio::join!(
            read_all_decoded(stdout_reader),
            read_all_decoded(stderr_reader)
        );
        let status = child.wait().await.ok();
        (stdout_text, stderr_text, status.and_then(|value| value.code()))
    };

    match tokio::time::timeout(std::time::Duration::from_secs(20), run).await {
        Ok((stdout_text, stderr_text, exit_code)) => Ok(json!({
            "stdout": stdout_text,
            "stderr": stderr_text,
            "exitCode": exit_code.unwrap_or(-1),
            "timedOut": false
        })),
        Err(_) => Ok(json!({
            "stdout": "",
            "stderr": "执行超时（20 秒）",
            "exitCode": -1,
            "timedOut": true
        })),
    }
}