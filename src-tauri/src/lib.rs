// Lyra Tauri 版入口：状态管理、命令注册、local-file 协议、单实例与窗口控制。
mod agent;
mod app;
mod commands;
mod comfy;
mod credentials;
mod files;
mod image;
mod images;
mod llm;
mod mcp;
mod models;
mod paper_cache;
mod repetition;
mod skills;
mod state;
mod storage;
mod tools;
mod web_tools;

use serde_json::json;
use tauri::Manager;

use state::AppState;

// —— local-file 协议：渲染层 <img src="local-file:///C:/..."> 的磁盘读取 ——

fn handle_local_file(uri: &str) -> Result<Vec<u8>, String> {
    let path = images::resolve_local_file_uri(uri)?;
    std::fs::read(&path).map_err(|error| format!("{}：{error}", path.display()))
}

// —— 启动 ——

// GUI 进程 stderr 不接控制台，panic 消息原本无声无息地丢——写到 exe 同目录
// lyra-panic.log（系统事件日志里没有 WER 崩溃记录，闪退原因只能靠这里定位）。
fn install_panic_log() {
    std::panic::set_hook(Box::new(|info| {
        let mut text = String::new();
        match info.payload().downcast_ref::<&str>() {
            Some(s) => text.push_str(s),
            None => match info.payload().downcast_ref::<String>() {
                Some(s) => text.push_str(s),
                None => text.push_str("(unknown panic payload)"),
            },
        }
        if let Some(location) = info.location() {
            text.push_str(&format!(
                "\n  at {}:{}:{}",
                location.file(),
                location.line(),
                location.column()
            ));
        }
        if let Some(thread) = std::thread::current().name() {
            text.push_str(&format!("\n  thread: {thread}"));
        }
        let path = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|p| p.join("lyra-panic.log")))
            .unwrap_or_else(|| std::path::PathBuf::from("lyra-panic.log"));
        use std::io::Write;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(file, "[{}] {}", crate::state::now_ms(), text);
        }
    }));
}

// —— 自动更新：定时检查（启动 + 每 60 秒）——

/// 检查 GitHub 清单一次：发现新版本就推送 app:updateAvailable。
/// `last_announced` 按版本去重，同一版本只推一次，避免前端通知每分钟重复弹出。
/// 网络错误（离线、清单未发布）静默跳过，下一个 tick 重试。
async fn check_and_announce_update(app: &tauri::AppHandle, last_announced: &mut Option<String>) {
    use tauri_plugin_updater::UpdaterExt;
    let Ok(updater) = app.updater() else {
        return;
    };
    match updater.check().await {
        Ok(Some(update)) => {
            if last_announced.as_deref() == Some(update.version.as_str()) {
                return;
            }
            *last_announced = Some(update.version.clone());
            state::emit_event(
                app,
                "app:updateAvailable",
                json!({
                    "version": update.version,
                    "currentVersion": update.current_version,
                    "body": update.body.unwrap_or_default()
                }),
            );
        }
        Ok(None) => {}
        Err(error) => {
            eprintln!("[updater] check failed: {error}");
        }
    }
}

pub fn run() {
    install_panic_log();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    // 单例锁按应用标识符（com.lyra.app）识别：dev 构建与生产构建同标识，
    // 生产在跑时 dev 会被当成“第二实例”直接退出。仅 release 启用单例锁，
    // dev 构建可与生产并存。
    #[cfg(not(debug_assertions))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
                // 第二实例携带的路径转交主实例：文件路径进待取队列并推送事件。
                let paths: Vec<String> = argv
                    .iter()
                    .skip(1)
                    .filter(|arg| !arg.is_empty() && !arg.starts_with('-'))
                    .filter(|arg| std::path::Path::new(arg).is_file())
                    .cloned()
                    .collect();
                if paths.is_empty() {
                    return;
                }
                if let Some(state) = app.try_state::<AppState>() {
                    state.pending_open_paths.lock().unwrap().extend(paths.iter().cloned());
                }
            state::emit_event(app, "app:openPaths", json!(paths));
        }));
    }

    builder
        .register_uri_scheme_protocol("local-file", |_app, request| {
            let uri = request.uri().to_string();
            match handle_local_file(&uri) {
                Ok(bytes) => {
                    eprintln!("[local-file] OK {uri} -> {} bytes", bytes.len());
                    tauri::http::Response::builder()
                        .status(200)
                        .header("Content-Type", images::mime_for_path(std::path::Path::new(&uri)))
                        .header("Access-Control-Allow-Origin", "*")
                        .body(bytes)
                        .unwrap_or_else(|_| tauri::http::Response::builder().status(500).body(Vec::new()).unwrap())
                }
                Err(error) => {
                    eprintln!("[local-file] FAIL {uri} -> {error}");
                    tauri::http::Response::builder()
                        .status(404)
                        .header("Access-Control-Allow-Origin", "*")
                        .body(Vec::new())
                        .unwrap()
                }
            }
        })
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?.to_path_buf();
            std::fs::create_dir_all(&app_data_dir).map_err(|error| error.to_string())?;
            let app_state = AppState::new(app_data_dir);
            // 会话账本落盘目录：内存账本随重启清零会让前缀缓存跌回 50-60%，
            // 磁盘账本让续用跨重启逐字节延续。
            llm::init_conversation_ledger_dir(app_state.state_dir.join("ledgers"));
            // MCP 管理器与图片队列共享状态。
            let manager = std::sync::Arc::new(mcp::McpManager::new(
                app.handle().clone(),
                app_state.mcp_config_path.clone(),
            ));
            *app_state.mcp.lock().unwrap() = Some(manager);
            image::set_shared_state(app_state.clone());
            // web_tools 无头渲染回退需要 AppHandle 创建隐藏窗口。
            web_tools::set_app_handle(app.handle());
            app.manage(app_state);
            // 事件驱动更新检查：启动查一次，之后每 60 秒轮询。发现新版本推送
            // app:updateAvailable（按版本去重），前端决定是否提示。
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let mut interval = tokio::time::interval(std::time::Duration::from_secs(60));
                    let mut last_announced: Option<String> = None;
                    loop {
                        interval.tick().await;
                        check_and_announce_update(&handle, &mut last_announced).await;
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // 应用与窗口
            app::app_get_version,
            app::app_take_open_paths,
            app::app_open_external,
            app::window_minimize,
            app::window_toggle_maximize,
            app::window_close,
            app::app_install_update,
            app::app_update_versions,
            app::app_install_version,
            // 持久化与会话
            storage::persistence_get,
            storage::persistence_set,
            storage::persistence_remove,
            storage::persistence_flush,
            storage::conversations_upsert_metadata,
            storage::conversations_upsert_message,
            storage::conversations_delete,
            storage::app_open_conversation_cache,
            // 工作区与文件
            files::workspace_open,
            files::workspace_tree,
            files::workspace_rename,
            files::workspace_watch,
            files::workspace_unwatch,
            files::files_read,
            files::files_read_detailed,
            files::files_write,
            files::files_search,
            files::files_rename,
            files::files_delete,
            files::files_create,
            files::files_duplicate,
            files::files_copy_to_directory,
            files::files_move_to_directory,
            files::files_reveal,
            files::files_open_external,
            // 模型与凭据
            models::model_discover,
            models::model_context,
            models::model_check_online,
            credentials::credentials_get_model_api_key,
            credentials::credentials_set_model_api_key,
            // Skill 与图片文件
            skills::skills_import,
            images::images_open,
            images::images_reveal,
            images::images_save_as,
            // ComfyUI 与图片生成
            comfy::comfy_discover_workflows,
            comfy::comfy_inspect,
            comfy::comfy_free,
            image::image_start,
            image::image_stop,
            // Agent
            agent::agent_start,
            agent::agent_guide,
            agent::agent_set_context_limit,
            agent::agent_user_file_edit,
            agent::agent_stop,
            agent::agent_sessions,
            agent::agent_replay,
            agent::agent_interrupt_repetition,
            agent::agent_approve,
            // 命令与终端
            commands::command_run,
            commands::command_stop,
            commands::code_run,
            // MCP
            mcp::mcp_list,
            mcp::mcp_save,
            mcp::mcp_delete,
            mcp::mcp_connect,
            mcp::mcp_disconnect,
            mcp::mcp_restart,
            mcp::mcp_call,
        ])
        .run(tauri::generate_context!())
        .expect("Lyra 启动失败");
}