// 交互终端：portable-pty 驱动 pwsh/powershell/cmd，输出经 terminal:event 推给 xterm。
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde_json::json;
use tauri::AppHandle;

use crate::state::{emit_event, AppState};

pub struct TerminalHandle {
    pub master: Mutex<Box<dyn MasterPty + Send>>,
    /// ConPTY 的 writer 只能 take 一次，取回后自持。
    pub writer: Mutex<Option<Box<dyn Write + Send>>>,
    pub child: Mutex<Box<dyn Child + Send>>,
}

impl TerminalHandle {
    pub fn write(&self, data: &[u8]) -> Result<(), String> {
        let mut writer = self.writer.lock().unwrap();
        writer
            .as_mut()
            .ok_or_else(|| "终端写入器已关闭".to_string())?
            .write_all(data)
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        self.master
            .lock()
            .unwrap()
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| error.to_string())
    }

    pub fn kill(&self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
        }
    }
}

/// 交互终端使用的 shell：优先 pwsh 7，其次 Windows PowerShell，最后 cmd。
fn terminal_shell_spec() -> (String, Vec<String>) {
    #[cfg(windows)]
    {
        let available = |command: &str| {
            let mut probe = std::process::Command::new("where.exe");
            crate::commands::no_console_window_std(&mut probe);
            probe
                .arg(command)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .map(|status| status.success())
                .unwrap_or(false)
        };
        if available("pwsh.exe") {
            return ("pwsh.exe".into(), vec!["-NoLogo".into()]);
        }
        if available("powershell.exe") {
            return ("powershell.exe".into(), vec!["-NoLogo".into()]);
        }
        return ("cmd.exe".into(), Vec::new());
    }
    #[cfg(not(windows))]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
        (shell, vec!["-i".into()])
    }
}

#[tauri::command]
pub async fn terminal_create(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    request: serde_json::Value,
) -> Result<bool, String> {
    let id = request.get("id").and_then(|value| value.as_str()).ok_or("终端缺少 id")?;
    let cwd = request.get("cwd").and_then(|value| value.as_str()).unwrap_or(".").to_string();
    let cols = request.get("cols").and_then(|value| value.as_u64()).unwrap_or(80) as u16;
    let rows = request.get("rows").and_then(|value| value.as_u64()).unwrap_or(24) as u16;

    // 已存在的同 id 终端先关掉。
    if let Some(existing) = state.terminals.lock().unwrap().remove(id) {
        existing.kill();
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|error| error.to_string())?;

    let (command, args) = terminal_shell_spec();
    let mut builder = CommandBuilder::new(&command);
    for arg in &args {
        builder.arg(arg);
    }
    builder.cwd(std::path::Path::new(&cwd));
    // 继承当前环境变量，保证 PATH/代理等可用。
    for (key, value) in std::env::vars() {
        builder.env(key, value);
    }

    let child = pair.slave.spawn_command(builder).map_err(|error| error.to_string())?;
    let master = pair.master;
    // ConPTY 的 writer 只能取一次：先取回自持，再克隆 reader。
    let writer = master.take_writer().map_err(|error| error.to_string())?;

    // 读线程：把 PTY 输出推给渲染层。
    let mut reader = master.try_clone_reader().map_err(|error| error.to_string())?;
    let app_for_output = app.clone();
    let id_owned = id.to_string();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let text = String::from_utf8_lossy(&buffer[..count]).to_string();
                    emit_event(
                        &app_for_output,
                        "terminal:event",
                        json!({ "id": id_owned, "type": "data", "data": text }),
                    );
                }
                Err(_) => break,
            }
        }
        emit_event(
            &app_for_output,
            "terminal:event",
            json!({ "id": id_owned, "type": "exit", "data": "" }),
        );
    });

    state.terminals.lock().unwrap().insert(
        id.to_string(),
        Arc::new(TerminalHandle {
            master: Mutex::new(master),
            writer: Mutex::new(Some(writer)),
            child: Mutex::new(child),
        }),
    );
    Ok(true)
}

#[tauri::command]
pub fn terminal_write(state: tauri::State<AppState>, id: String, data: String) -> Result<bool, String> {
    let terminals = state.terminals.lock().unwrap();
    match terminals.get(&id) {
        Some(handle) => handle.write(data.as_bytes()).map(|_| true),
        None => Err(format!("终端不存在：{id}")),
    }
}

#[tauri::command]
pub fn terminal_resize(state: tauri::State<AppState>, id: String, cols: u16, rows: u16) -> Result<bool, String> {
    let terminals = state.terminals.lock().unwrap();
    match terminals.get(&id) {
        Some(handle) => handle.resize(cols, rows).map(|_| true),
        None => Err(format!("终端不存在：{id}")),
    }
}

#[tauri::command]
pub fn terminal_close(state: tauri::State<AppState>, id: String) -> Result<bool, String> {
    if let Some(handle) = state.terminals.lock().unwrap().remove(&id) {
        handle.kill();
    }
    Ok(true)
}