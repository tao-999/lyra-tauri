// MCP 服务管理：配置持久化、stdio/http 连接、工具清单与调用。
// 对齐 Electron 版 mcp.ts 的 McpManager：命名空间 mcp__{server}__{tool}，
// 状态快照经 mcp:status 事件推送。
use std::collections::HashMap;
use std::fs;
use std::sync::{Arc, Mutex};

use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::state::{emit_event, AppState};

/// stdio 连接：子进程 + 写端/读端自持（ConPTY 同款 take 语义）。
pub struct StdioConnection {
    /// 仅自持防回收；kill 走 writer/reader 关闭。
    #[allow(dead_code)]
    pub child: tokio::process::Child,
    pub writer: Option<tokio::process::ChildStdin>,
    pub reader: Option<tokio::process::ChildStdout>,
}

#[derive(Clone, Debug)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub transport: String,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    pub url: Option<String>,
    pub headers: HashMap<String, String>,
    pub enabled: bool,
    pub auto_connect: bool,
}

impl McpServerConfig {
    fn from_value(value: &Value) -> Option<Self> {
        Some(Self {
            id: value.get("id")?.as_str()?.to_string(),
            name: value.get("name")?.as_str()?.to_string(),
            transport: value.get("transport")?.as_str()?.to_string(),
            command: value.get("command").and_then(|value| value.as_str()).map(str::to_string),
            args: value
                .get("args")
                .and_then(|value| value.as_array())
                .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
            env: value
                .get("env")
                .and_then(|value| value.as_object())
                .map(|object| {
                    object
                        .iter()
                        .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
                        .collect()
                })
                .unwrap_or_default(),
            url: value.get("url").and_then(|value| value.as_str()).map(str::to_string),
            headers: value
                .get("headers")
                .and_then(|value| value.as_object())
                .map(|object| {
                    object
                        .iter()
                        .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
                        .collect()
                })
                .unwrap_or_default(),
            enabled: value.get("enabled").and_then(|value| value.as_bool()).unwrap_or(true),
            auto_connect: value.get("autoConnect").and_then(|value| value.as_bool()).unwrap_or(false),
        })
    }

    fn to_value(&self) -> Value {
        let mut object = Map::new();
        object.insert("id".into(), json!(self.id));
        object.insert("name".into(), json!(self.name));
        object.insert("transport".into(), json!(self.transport));
        if let Some(command) = &self.command {
            object.insert("command".into(), json!(command));
        }
        object.insert("args".into(), json!(self.args));
        object.insert("env".into(), json!(self.env));
        if let Some(url) = &self.url {
            object.insert("url".into(), json!(url));
        }
        object.insert("headers".into(), json!(self.headers));
        object.insert("enabled".into(), json!(self.enabled));
        object.insert("autoConnect".into(), json!(self.auto_connect));
        Value::Object(object)
    }
}

#[derive(Clone, Debug)]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub namespaced_name: String,
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

#[derive(Clone)]
struct Connection {
    state: String,
    error: Option<String>,
    tool_count: Option<u64>,
    connected_at: Option<u128>,
    tools: Vec<McpToolInfo>,
    /// stdio 传输时持有子进程与写端；http 为 None。
    stdio: Option<Arc<Mutex<StdioConnection>>>,
}

pub struct McpManager {
    app: AppHandle,
    config_path: std::path::PathBuf,
    configs: Mutex<Vec<McpServerConfig>>,
    connections: Mutex<HashMap<String, Connection>>,
    /// 命名空间名 → (serverId, toolName)
    registry: Mutex<HashMap<String, (String, String)>>,
}

fn sanitize_name_part(value: &str) -> String {
    value
        .chars()
        .map(|character| if character.is_alphanumeric() || character == '_' { character } else { '_' })
        .collect()
}

/// 把 MCP callTool 结果拼成给模型/用户看的文本（对齐 Electron 版 formatMcpToolResult）。
fn format_mcp_tool_result(result: &Value) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(items) = result.get("content").and_then(Value::as_array) {
        for item in items {
            match item.get("type").and_then(Value::as_str).unwrap_or_default() {
                "text" => parts.push(item.get("text").and_then(Value::as_str).unwrap_or_default().to_string()),
                "image" => parts.push(format!("[image {}]", item.get("mimeType").and_then(Value::as_str).unwrap_or("image"))),
                "resource" => parts.push("[resource]".to_string()),
                other => parts.push(format!("[{other}]")),
            }
        }
    }
    let text = parts.join("\n").trim().to_string();
    if result.get("isError").and_then(Value::as_bool).unwrap_or(false) {
        return format!("MCP 工具返回错误：\n{}", if text.is_empty() { "（无错误信息）" } else { &text });
    }
    if text.is_empty() { "（空结果）".to_string() } else { text }
}

/// 从 SSE 流文本里提取最后一个 data: 载荷（Streamable HTTP 常见响应形态）。
fn extract_sse_payload(body: &str) -> Option<Value> {
    let mut last: Option<Value> = None;
    for line in body.lines() {
        if let Some(payload) = line.strip_prefix("data:") {
            let payload = payload.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(parsed) = serde_json::from_str::<Value>(payload) {
                last = Some(parsed);
            }
        }
    }
    last
}

/// 解析 HTTP JSON-RPC 响应体：纯 JSON 或 SSE 流都支持。
fn parse_rpc_body(body: &str, content_type: Option<&str>) -> Result<Value, String> {
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        return Ok(parsed);
    }
    if content_type.map(|value| value.contains("text/event-stream")).unwrap_or(false) {
        if let Some(parsed) = extract_sse_payload(body) {
            return Ok(parsed);
        }
    }
    Err(format!("无法解析 MCP 响应：{}", body.chars().take(200).collect::<String>()))
}

impl McpManager {
    pub fn new(app: AppHandle, config_path: std::path::PathBuf) -> Self {
        let configs = read_configs(&config_path);
        Self {
            app,
            config_path,
            configs: Mutex::new(configs),
            connections: Mutex::new(HashMap::new()),
            registry: Mutex::new(HashMap::new()),
        }
    }

    pub fn snapshot(&self) -> Value {
        let configs: Vec<Value> = self.configs.lock().unwrap().iter().map(|config| config.to_value()).collect();
        let statuses: Map<String, Value> = self
            .connections
            .lock()
            .unwrap()
            .iter()
            .map(|(id, connection)| {
                let mut status = Map::new();
                status.insert("state".into(), json!(connection.state));
                if let Some(error) = &connection.error {
                    status.insert("error".into(), json!(error));
                }
                if let Some(count) = connection.tool_count {
                    status.insert("toolCount".into(), json!(count));
                }
                if let Some(connected_at) = connection.connected_at {
                    status.insert("connectedAt".into(), json!(connected_at));
                }
                (id.clone(), Value::Object(status))
            })
            .collect();
        let tools: Vec<Value> = self
            .connections
            .lock()
            .unwrap()
            .values()
            .flat_map(|connection| connection.tools.iter())
            .map(|tool| {
                json!({
                    "serverId": tool.server_id,
                    "serverName": tool.server_name,
                    "namespacedName": tool.namespaced_name,
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema
                })
            })
            .collect();
        json!({ "configs": configs, "statuses": statuses, "tools": tools })
    }

    fn publish_status(&self) {
        emit_event(&self.app, "mcp:status", self.snapshot());
    }

    fn save_configs(&self) -> Result<(), String> {
        let configs: Vec<Value> = self.configs.lock().unwrap().iter().map(|config| config.to_value()).collect();
        fs::write(&self.config_path, serde_json::to_string_pretty(&json!(configs)).unwrap_or_default())
            .map_err(|error| error.to_string())
    }

    #[allow(dead_code)]
    pub fn list_configs(&self) -> Vec<McpServerConfig> {
        self.configs.lock().unwrap().clone()
    }

    pub fn save_config(&self, config: McpServerConfig) -> Result<McpServerConfig, String> {
        let mut configs = self.configs.lock().unwrap();
        match configs.iter_mut().find(|existing| existing.id == config.id) {
            Some(existing) => *existing = config.clone(),
            None => configs.push(config.clone()),
        }
        self.save_configs()?;
        drop(configs);
        self.publish_status();
        Ok(config)
    }

    pub fn delete_config(&self, id: &str) -> Result<(), String> {
        self.configs.lock().unwrap().retain(|config| config.id != id);
        self.connections.lock().unwrap().remove(id);
        self.registry.lock().unwrap().retain(|_, (server_id, _)| server_id != id);
        self.save_configs()?;
        self.publish_status();
        Ok(())
    }

    /// 连接一个服务：stdio 起子进程走 JSON-RPC 握手 + tools/list；http 走 Streamable HTTP。
    pub async fn connect(&self, id: &str) -> Result<(), String> {
        let config = self
            .configs
            .lock()
            .unwrap()
            .iter()
            .find(|config| config.id == id)
            .cloned()
            .ok_or_else(|| format!("MCP 服务不存在：{id}"))?;

        {
            let mut connections = self.connections.lock().unwrap();
            connections.insert(
                id.to_string(),
                Connection {
                    state: "connecting".into(),
                    error: None,
                    tool_count: None,
                    connected_at: None,
                    tools: Vec::new(),
                    stdio: None,
                },
            );
        }
        self.publish_status();

        let result = match config.transport.as_str() {
            "http" => self.connect_http(&config).await,
            _ => self.connect_stdio(&config).await,
        };

        match result {
            Ok(tools) => {
                self.register_tools(&config.id, &config.name, tools);
                let mut connections = self.connections.lock().unwrap();
                if let Some(connection) = connections.get_mut(id) {
                    connection.state = "connected".into();
                    connection.connected_at = Some(crate::state::now_ms());
                }
            }
            Err(error) => {
                let mut connections = self.connections.lock().unwrap();
                if let Some(connection) = connections.get_mut(id) {
                    connection.state = "error".into();
                    connection.error = Some(error);
                }
            }
        }
        self.publish_status();
        Ok(())
    }

    /// stdio：起子进程 → initialize 握手 → initialized 通知 → tools/list。
    async fn connect_stdio(&self, config: &McpServerConfig) -> Result<Vec<(String, Option<String>, Value)>, String> {
        let command = config.command.clone().ok_or("stdio 服务缺少启动命令")?;
        // 先直接 spawn；Windows 下失败（如 PATH 里的 npx.cmd 解析不到）回退 PowerShell -Command，
        // PowerShell 按 PATHEXT 解析 .cmd/.bat/.exe，无需 cmd。
        let mut child = match spawn_stdio_child(&command, &config.args, &config.env) {
            Ok(child) => child,
            Err(first_error) if cfg!(windows) => {
                let mut command_line = format!("& '{}'", command.replace('\'', "''"));
                for arg in config.args.iter() {
                    command_line.push_str(&format!(" '{}'", arg.replace('\'', "''")));
                }
                let ps_args: Vec<String> = vec![
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    command_line,
                ];
                match spawn_stdio_child("powershell.exe", &ps_args, &config.env) {
                    Ok(child) => child,
                    Err(second_error) => {
                        return Err(format!("{first_error}（PowerShell 回退也失败：{second_error}）"))
                    }
                }
            }
            Err(error) => return Err(error.to_string()),
        };
        let writer = child.stdin.take().ok_or("stdio 子进程缺少 stdin")?;
        let stdout = child.stdout.take().ok_or("stdio 子进程缺少 stdout")?;

        // initialize 握手（30 秒超时，对齐 Electron 版 CONNECT_TIMEOUT_MS）。
        // 成功后把 writer/stdout 原样交还，存进连接表供 call_tool 复用。
        let handshake = async {
            let mut writer = writer;
            let mut reader = stdout;
            send_rpc(&mut writer, 1, "initialize", json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "lyra", "version": "1.0.0" }
            }))
            .await?;
            let initialized = read_rpc_response(&mut reader, 1).await?;
            if initialized.get("error").is_some() {
                return Err(format!("initialize 失败：{}", initialized["error"].to_string()));
            }
            send_notification(&mut writer, "notifications/initialized", json!({})).await?;
            send_rpc(&mut writer, 2, "tools/list", json!({})).await?;
            let listed = read_rpc_response(&mut reader, 2).await?;
            if listed.get("error").is_some() {
                return Err(format!("tools/list 失败：{}", listed["error"].to_string()));
            }
            Ok((listed, writer, reader))
        };
        let (listed, writer, reader) = match tokio::time::timeout(std::time::Duration::from_secs(30), handshake).await {
            Ok(result) => result?,
            Err(_) => return Err("连接超时（30 秒）".to_string()),
        };

        let tools = extract_tool_list(&listed);
        // 子进程与写端/读端自持进连接表，供后续 call_tool 复用。
        let connection = Arc::new(Mutex::new(StdioConnection { child, writer: Some(writer), reader: Some(reader) }));
        self.connections.lock().unwrap().insert(config.id.clone(), Connection {
            state: "connecting".into(),
            error: None,
            tool_count: None,
            connected_at: None,
            tools: Vec::new(),
            stdio: Some(connection),
        });
        Ok(tools)
    }

    /// http：Streamable HTTP —— initialize → initialized 通知 → tools/list。
    async fn connect_http(&self, config: &McpServerConfig) -> Result<Vec<(String, Option<String>, Value)>, String> {
        let url = config.url.clone().ok_or("http 服务缺少 url")?;
        // no_proxy：MCP http 服务多为本地/局域网，不走环境变量代理（对齐 Electron fetch）。
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(30))
            .no_proxy()
            .build()
            .map_err(|error| error.to_string())?;
        let post = |body: Value| {
            post_rpc(client.clone(), url.clone(), &config.headers, body)
        };

        let initialized = post(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "lyra", "version": "1.0.0" }
            }
        }))
        .await?;
        if initialized.get("error").is_some() {
            return Err(format!("initialize 失败：{}", initialized["error"]));
        }
        let _ = post(json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized",
            "params": {}
        }))
        .await;
        let listed = post(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }))
        .await?;
        if listed.get("error").is_some() {
            return Err(format!("tools/list 失败：{}", listed["error"]));
        }
        Ok(extract_tool_list(&listed))
    }

    pub fn disconnect(&self, id: &str) -> Result<(), String> {
        if let Some(connection) = self.connections.lock().unwrap().remove(id) {
            // stdio 子进程随 StdioConnection drop 被 kill_on_drop 回收。
            drop(connection);
        }
        self.registry.lock().unwrap().retain(|_, (server_id, _)| server_id != id);
        self.publish_status();
        Ok(())
    }

    pub async fn restart(&self, id: &str) -> Result<(), String> {
        self.disconnect(id)?;
        self.connect(id).await
    }

    /// 按命名空间名调用工具：stdio 走子进程 JSON-RPC；http 走 POST tools/call。
    pub async fn call_tool(&self, namespaced_name: &str, args: Value) -> Result<String, String> {
        let entry = self
            .registry
            .lock()
            .unwrap()
            .get(namespaced_name)
            .cloned()
            .ok_or_else(|| format!("未注册的 MCP 工具：{namespaced_name}"))?;
        let connection = self
            .connections
            .lock()
            .unwrap()
            .get(&entry.0)
            .cloned()
            .ok_or_else(|| format!("MCP 服务未连接：{namespaced_name}"))?;
        if connection.state != "connected" {
            return Err(format!("MCP 服务未连接：{namespaced_name}"));
        }
        let config = self
            .configs
            .lock()
            .unwrap()
            .iter()
            .find(|config| config.id == entry.0)
            .cloned()
            .ok_or_else(|| format!("MCP 服务配置缺失：{namespaced_name}"))?;

        if config.transport == "http" {
            let url = config.url.clone().ok_or("http 服务缺少 url")?;
            let client = reqwest::Client::builder()
                .no_proxy()
                .build()
                .unwrap_or_default();
            let mut request = client
                .post(&url)
                .header("Accept", "application/json, text/event-stream")
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "tools/call",
                    "params": { "name": entry.1, "arguments": args }
                }));
            for (key, value) in &config.headers {
                request = request.header(key.as_str(), value.as_str());
            }
            let response = request.send().await.map_err(|error| error.to_string())?;
            if !response.status().is_success() {
                return Err(format!("HTTP {}", response.status()));
            }
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string);
            let body_text = response.text().await.map_err(|error| error.to_string())?;
            let body = parse_rpc_body(&body_text, content_type.as_deref())?;
            if let Some(error) = body.get("error") {
                return Err(format!("MCP 工具调用失败：{error}"));
            }
            return Ok(body
                .get("result")
                .map(format_mcp_tool_result)
                .unwrap_or_else(|| body.to_string()));
        }

        // stdio：向子进程发 tools/call 并读回响应。
        let stdio = connection.stdio.clone().ok_or("stdio 连接缺失")?;
        let (mut writer, mut reader) = {
            let mut guard = stdio.lock().unwrap();
            let connection = &mut *guard;
            let writer = connection.writer.take().ok_or("stdio 写端已关闭")?;
            let reader = connection.reader.take().ok_or("stdio 读端已关闭")?;
            (writer, reader)
        };
        // 借用而非 move：调用结束后 writer/reader 还要放回连接表。
        let call = async {
            send_rpc(&mut writer, 3, "tools/call", json!({ "name": entry.1, "arguments": args })).await?;
            read_rpc_response(&mut reader, 3).await
        };
        let response = match tokio::time::timeout(std::time::Duration::from_secs(120), call).await {
            Ok(result) => result.map_err(|error| error)?,
            Err(_) => return Err(format!("MCP 工具调用超时（120 秒）：{namespaced_name}")),
        };
        // 把写端/读端放回连接表，供后续调用复用。
        {
            let mut guard = stdio.lock().unwrap();
            guard.writer = Some(writer);
            guard.reader = Some(reader);
        }
        if let Some(error) = response.get("error") {
            return Err(format!("MCP 工具调用失败：{error}"));
        }
        Ok(response
            .get("result")
            .map(format_mcp_tool_result)
            .unwrap_or_else(|| response.to_string()))
    }

    /// 当前「已启用且已连接」的服务所提供、可注入 agent 的工具定义（OpenAI tools 格式）。
    pub fn tool_definitions(&self) -> Vec<Value> {
        let configs: Vec<McpServerConfig> = self.configs.lock().unwrap().clone();
        let connections = self.connections.lock().unwrap();
        let mut definitions = Vec::new();
        for config in configs {
            if !config.enabled {
                continue;
            }
            let Some(connection) = connections.get(&config.id) else { continue };
            if connection.state != "connected" {
                continue;
            }
            for tool in &connection.tools {
                definitions.push(json!({
                    "type": "function",
                    "function": {
                        "name": tool.namespaced_name,
                        "description": tool.description.clone().unwrap_or_else(|| format!("MCP 工具 {}（来自服务 {}）", tool.name, tool.server_name)),
                        "parameters": if tool.input_schema.is_object() { tool.input_schema.clone() } else { json!({ "type": "object", "properties": {} }) }
                    }
                }));
            }
        }
        definitions
    }

    /// 命名空间名是否属于本管理器（chat/agent 分发用）。
    #[allow(dead_code)]
    pub fn has_tool(&self, namespaced_name: &str) -> bool {
        self.registry.lock().unwrap().contains_key(namespaced_name)
    }

    /// 从配置重建工具注册表（连接成功后由外部触发）。
    pub fn register_tools(&self, server_id: &str, server_name: &str, tools: Vec<(String, Option<String>, Value)>) {
        let mut registry = self.registry.lock().unwrap();
        let used: std::collections::HashSet<String> = registry.keys().cloned().collect();
        let mut infos = Vec::new();
        for (name, description, input_schema) in tools {
            let base = format!("mcp__{}__{}", sanitize_name_part(server_name), sanitize_name_part(&name));
            let namespaced = if used.contains(&base) {
                format!("{base}_2")
            } else {
                base
            };
            registry.insert(namespaced.clone(), (server_id.to_string(), name.clone()));
            infos.push(McpToolInfo {
                server_id: server_id.to_string(),
                server_name: server_name.to_string(),
                namespaced_name: namespaced,
                name,
                description,
                input_schema,
            });
        }
        drop(registry);
        let mut connections = self.connections.lock().unwrap();
        if let Some(connection) = connections.get_mut(server_id) {
            connection.tools.extend(infos);
            connection.tool_count = Some(connection.tools.len() as u64);
        }
    }
}

fn read_configs(path: &std::path::Path) -> Vec<McpServerConfig> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value.as_array().cloned())
        .map(|items| items.iter().filter_map(McpServerConfig::from_value).collect())
        .unwrap_or_default()
}

/// 按给定命令/参数/环境变量 spawn 一个 stdio 子进程。
fn spawn_stdio_child(
    command: &str,
    args: &[String],
    env: &HashMap<String, String>,
) -> Result<tokio::process::Child, std::io::Error> {
    let mut builder = tokio::process::Command::new(command);
    builder.args(args);
    #[cfg(windows)]
    crate::commands::no_console_window(&mut builder);
    for (key, value) in env {
        builder.env(key, value);
    }
    builder
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
}

/// 向 stdio 子进程发一条 JSON-RPC 请求（换行分隔）。
async fn send_rpc<W>(writer: &mut W, id: u64, method: &str, params: Value) -> Result<(), String>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::AsyncWriteExt;
    let payload = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    writer
        .write_all(format!("{payload}\n").as_bytes())
        .await
        .map_err(|error| error.to_string())?;
    writer.flush().await.map_err(|error| error.to_string())
}

/// 向 stdio 子进程发一条 JSON-RPC 通知（无 id）。
async fn send_notification<W>(writer: &mut W, method: &str, params: Value) -> Result<(), String>
where
    W: tokio::io::AsyncWrite + Unpin,
{
    use tokio::io::AsyncWriteExt;
    let payload = json!({ "jsonrpc": "2.0", "method": method, "params": params });
    writer
        .write_all(format!("{payload}\n").as_bytes())
        .await
        .map_err(|error| error.to_string())?;
    writer.flush().await.map_err(|error| error.to_string())
}

/// 从 stdio 读回指定 id 的响应；跳过通知与其他 id 的消息。
/// 逐字节读到换行为止（JSON-RPC 消息很小，避免 BufReader 吞掉 ChildStdout 所有权）。
async fn read_rpc_response<R>(reader: &mut R, expected_id: u64) -> Result<Value, String>
where
    R: tokio::io::AsyncRead + Unpin,
{
    use tokio::io::AsyncReadExt;
    let mut line: Vec<u8> = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match reader.read(&mut byte).await {
            Ok(0) => return Err("stdio 子进程已退出".to_string()),
            Ok(_) => {}
            Err(error) => return Err(error.to_string()),
        }
        if byte[0] == b'\n' {
            let trimmed = String::from_utf8_lossy(&line).trim().to_string();
            line.clear();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(parsed) = serde_json::from_str::<Value>(&trimmed) else { continue };
            if parsed.get("id").and_then(Value::as_u64) == Some(expected_id) {
                return Ok(parsed);
            }
        } else {
            line.push(byte[0]);
        }
    }
}

/// 向 Streamable HTTP 端点 POST 一条 JSON-RPC 消息并解析响应。
async fn post_rpc(
    client: reqwest::Client,
    url: String,
    headers: &HashMap<String, String>,
    body: Value,
) -> Result<Value, String> {
    let mut request = client
        .post(&url)
        .header("Accept", "application/json, text/event-stream")
        .json(&body);
    for (key, value) in headers {
        request = request.header(key.as_str(), value.as_str());
    }
    let response = request.send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let body_text = response.text().await.map_err(|error| error.to_string())?;
    parse_rpc_body(&body_text, content_type.as_deref())
}

/// 从 tools/list 响应提取 (name, description, inputSchema) 清单。
fn extract_tool_list(listed: &Value) -> Vec<(String, Option<String>, Value)> {
    listed
        .pointer("/result/tools")
        .and_then(Value::as_array)
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| {
                    let name = tool.get("name").and_then(Value::as_str)?.to_string();
                    let description = tool
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let input_schema = tool
                        .get("inputSchema")
                        .cloned()
                        .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                    Some((name, description, input_schema))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[tauri::command]
pub fn mcp_list(state: tauri::State<AppState>) -> Result<Value, String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    Ok(manager.snapshot())
}

#[tauri::command]
pub fn mcp_save(state: tauri::State<AppState>, config: Value) -> Result<Value, String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    let parsed = McpServerConfig::from_value(&config).ok_or("MCP 配置格式错误")?;
    Ok(manager.save_config(parsed)?.to_value())
}

#[tauri::command]
pub fn mcp_delete(state: tauri::State<AppState>, id: String) -> Result<(), String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    manager.delete_config(&id)
}

#[tauri::command]
pub async fn mcp_connect(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    manager.connect(&id).await
}

#[tauri::command]
pub fn mcp_disconnect(state: tauri::State<AppState>, id: String) -> Result<(), String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    manager.disconnect(&id)
}

#[tauri::command]
pub async fn mcp_restart(state: tauri::State<'_, AppState>, id: String) -> Result<(), String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    manager.restart(&id).await
}

#[tauri::command]
pub async fn mcp_call(state: tauri::State<'_, AppState>, namespaced_name: String, args: Value) -> Result<String, String> {
    let manager = state.mcp.lock().unwrap().clone().ok_or("MCP 管理器未初始化")?;
    manager.call_tool(&namespaced_name, args).await
}