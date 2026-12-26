// ComfyUI 集成：工作流发现、连接检查、显存释放。
// 对齐 Electron 版 comfy.ts 的 discoverComfyWorkflows / inspectComfyWorkflow / freeComfyMemory。
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

fn collect_json_files(directory: &Path, depth: usize) -> Vec<PathBuf> {
    if depth > 5 {
        return Vec::new();
    }
    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(directory) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                files.extend(collect_json_files(&path, depth + 1));
            } else if path
                .extension()
                .map(|extension| extension.to_string_lossy().to_lowercase() == "json")
                .unwrap_or(false)
            {
                files.push(path);
            }
        }
    }
    files
}

fn sha1_hex(value: &str) -> String {
    use sha1::{Digest, Sha1};
    let mut hasher = Sha1::new();
    hasher.update(value.to_lowercase().as_bytes());
    hasher.finalize().iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 链接输入值（[nodeId, slot] 形式）→ 上游节点 id。
fn linked_node_id(value: &Value) -> Option<String> {
    value_as_string(value.as_array()?.first()?)
}

fn value_as_string(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

/// 从工作流 JSON 提取可配置参数（对齐 Electron 版 parseComfyWorkflow）。
fn parse_workflow(value: &Value, source_path: &Path) -> Option<Value> {
    let nodes = prune_to_image_outputs(&read_workflow(value)?);

    // 必须包含图片输出节点。
    let has_output = nodes.values().any(|node| {
        let class_type = node.get("class_type").and_then(|value| value.as_str()).unwrap_or_default();
        class_type.eq_ignore_ascii_case("saveimage") || class_type.eq_ignore_ascii_case("previewimage")
    });
    if !has_output {
        return None;
    }

    // Steps 节点：优先取带数值 steps 且 positive 已连线的 sampler，否则退而求其次取 sampler/scheduler。
    let has_numeric_steps = |node: &Value| node.pointer("/inputs/steps").and_then(|value| value.as_f64()).is_some();
    let class_contains = |node: &Value, word: &str| {
        node.get("class_type")
            .and_then(|value| value.as_str())
            .map(|class_type| class_type.to_lowercase().contains(word))
            .unwrap_or(false)
    };
    let sampler_entry = nodes.iter().find(|(_, node)| {
        class_contains(node, "sampler")
            && has_numeric_steps(node)
            && node.pointer("/inputs/positive").and_then(linked_node_id).is_some()
    });
    let (steps_node_id, steps_node) = sampler_entry.or_else(|| {
        nodes.iter().find(|(_, node)| {
            (class_contains(node, "sampler") || class_contains(node, "scheduler")) && has_numeric_steps(node)
        })
    })?;

    // 正向 Prompt 文本节点：显式标题优先，其次从 sampler.positive 沿上游找，最后全局找。
    let prompt_node_id = explicit_prompt_entry(&nodes)
        .map(|(id, _)| id.clone())
        .or_else(|| {
            let positive_start = steps_node.pointer("/inputs/positive").and_then(linked_node_id);
            find_upstream_node(
                &nodes,
                positive_start.as_deref(),
                &|node| prompt_candidate(node) && !is_excluded_prompt(node),
                &mut std::collections::HashSet::new(),
            )
        })
        .or_else(|| {
            nodes
                .iter()
                .find(|(_, node)| prompt_candidate(node) && !is_excluded_prompt(node))
                .map(|(id, _)| id.clone())
        })?;
    let prompt_node = nodes.get(&prompt_node_id)?;
    let prompt_input_name = prompt_input_name_for(prompt_node)?;

    // 模型加载节点。
    let model_entry = nodes.iter().find_map(|(node_id, node)| {
        ["ckpt_name", "unet_name", "diffusion_model", "model_name", "model"]
            .iter()
            .find_map(|name| {
                node.pointer(&format!("/inputs/{name}"))
                    .and_then(|value| value.as_str())
                    .map(|input_name| (node_id.clone(), name.to_string(), input_name.to_string()))
            })
    })?;
    let (model_node_id, model_input_name, default_model) = model_entry;

    // 尺寸相关字段（对齐 Electron parseComfyWorkflow 的 sizeEntry / aspectRatioEntry）。
    let numeric_input = |node: &Value, name: &str| {
        node.pointer(&format!("/inputs/{name}")).and_then(|value| value.as_f64())
    };
    let string_input = |node: &Value, name: &str| {
        node.pointer(&format!("/inputs/{name}"))
            .and_then(|value| value.as_str())
            .map(str::to_string)
    };
    let size_entry = nodes
        .iter()
        .find(|(_, node)| {
            numeric_input(node, "width").is_some()
                && numeric_input(node, "height").is_some()
                && ["latent", "image", "size", "resolution"].iter().any(|word| class_contains(node, word))
        })
        .or_else(|| {
            nodes.iter().find(|(_, node)| {
                numeric_input(node, "width").is_some() && numeric_input(node, "height").is_some()
            })
        });
    let aspect_ratio_entry = nodes
        .iter()
        .find_map(|(node_id, node)| {
            ["aspect_ratio", "aspectRatio", "ratio", "aspect"].iter().find_map(|name| {
                string_input(node, name).map(|input_name| (node_id.clone(), node, name.to_string(), input_name))
            })
        })
        .filter(|(_, node, _, _)| {
            let class_type = node
                .get("class_type")
                .and_then(|value| value.as_str())
                .unwrap_or_default()
                .to_lowercase();
            let title = prompt_title(node);
            ["resolution", "aspect", "ratio", "尺寸", "比例"]
                .iter()
                .any(|word| class_type.contains(word) || title.contains(word))
        });
    let (aspect_ratio_node_id, aspect_ratio_input_name, aspect_ratio_node_class, default_aspect_ratio) =
        match &aspect_ratio_entry {
            Some((node_id, node, input_name, value)) => (
                Some(node_id.clone()),
                Some(input_name.clone()),
                node.get("class_type").and_then(|value| value.as_str()).map(str::to_string),
                Some(value.clone()),
            ),
            None => (None, None, None, None),
        };
    let megapixels_input_name = aspect_ratio_entry.as_ref().and_then(|(_, node, _, _)| {
        ["megapixels", "megapixel", "mp"]
            .iter()
            .find_map(|name| numeric_input(node, name).map(|_| name.to_string()))
    });
    let multiple_input_name = aspect_ratio_entry.as_ref().and_then(|(_, node, _, _)| {
        ["multiple", "divisible_by", "alignment"]
            .iter()
            .find_map(|name| numeric_input(node, name).map(|_| name.to_string()))
    });
    let aspect_ratio_options: Vec<Value> = match &aspect_ratio_entry {
        Some((_, node, _, _))
            if node.get("class_type").and_then(|value| value.as_str()) == Some("ResolutionSelector") =>
        {
            [
                "1:1 (Square)",
                "2:3 (Portrait Photo)",
                "3:2 (Photo)",
                "3:4 (Portrait Standard)",
                "4:3 (Standard)",
                "9:16 (Portrait Widescreen)",
                "16:9 (Widescreen)",
                "21:9 (Ultrawide)",
            ]
            .iter()
            .map(|ratio| json!(ratio))
            .collect()
        }
        _ => match &default_aspect_ratio {
            Some(value) => vec![json!(value)],
            None => Vec::new(),
        },
    };

    let name = source_path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| "workflow".into());

    Some(json!({
        "id": format!("comfy-{}", &sha1_hex(&source_path.display().to_string())[..16]),
        "name": name,
        "sourcePath": source_path.display().to_string(),
        "workflow": nodes,
        "promptNodeId": prompt_node_id,
        "promptInputName": prompt_input_name,
        "stepsNodeId": steps_node_id,
        "stepsInputName": "steps",
        "modelNodeId": model_node_id,
        "modelInputName": model_input_name,
        "modelNodeClass": nodes.get(&model_node_id)?.get("class_type")?.as_str()?,
        "widthNodeId": size_entry.map(|(id, _)| id.clone()),
        "widthInputName": size_entry.map(|_| json!("width")),
        "heightNodeId": size_entry.map(|(id, _)| id.clone()),
        "heightInputName": size_entry.map(|_| json!("height")),
        "sizeMode": if aspect_ratio_entry.is_some() {
            json!("aspect_ratio")
        } else if size_entry.is_some() {
            json!("dimensions")
        } else {
            json!("workflow")
        },
        "aspectRatioNodeId": aspect_ratio_node_id,
        "aspectRatioInputName": aspect_ratio_input_name,
        "aspectRatioNodeClass": aspect_ratio_node_class,
        "megapixelsNodeId": megapixels_input_name.as_ref().map(|_| aspect_ratio_node_id.clone()).flatten(),
        "megapixelsInputName": megapixels_input_name,
        "multipleNodeId": multiple_input_name.as_ref().map(|_| aspect_ratio_node_id.clone()).flatten(),
        "multipleInputName": multiple_input_name,
        "aspectRatioOptions": if aspect_ratio_options.is_empty() { Value::Null } else { json!(aspect_ratio_options) },
        "defaultSteps": steps_node.pointer("/inputs/steps").and_then(|value| value.as_f64()).filter(|value| *value != 0.0).unwrap_or(20.0),
        "defaultWidth": size_entry.map(|(_, node)| numeric_input(node, "width").filter(|value| *value != 0.0).unwrap_or(1024.0)),
        "defaultHeight": size_entry.map(|(_, node)| numeric_input(node, "height").filter(|value| *value != 0.0).unwrap_or(1024.0)),
        "defaultAspectRatio": default_aspect_ratio,
        "defaultMegapixels": match (&megapixels_input_name, &aspect_ratio_entry) {
            (Some(name), Some((_, node, _, _))) => {
                Some(numeric_input(node, name).filter(|value| *value != 0.0).unwrap_or(1.0))
            }
            _ => None,
        },
        "defaultMultiple": match (&multiple_input_name, &aspect_ratio_entry) {
            (Some(name), Some((_, node, _, _))) => {
                Some(numeric_input(node, name).filter(|value| *value != 0.0).unwrap_or(8.0))
            }
            _ => None,
        },
        "defaultModel": default_model
    }))
}

fn prompt_input_name_for(node: &Value) -> Option<String> {
    ["text", "value", "prompt", "string", "positive"]
        .iter()
        .find(|name| node.pointer(&format!("/inputs/{name}")).and_then(|value| value.as_str()).is_some())
        .map(|name| name.to_string())
}

fn prompt_title(node: &Value) -> String {
    node.pointer("/_meta/title")
        .and_then(|value| value.as_str())
        .unwrap_or_default()
        .to_lowercase()
}

fn is_excluded_prompt(node: &Value) -> bool {
    let title = prompt_title(node);
    ["negative", "system", "反向", "负面", "系统"].iter().any(|word| title.contains(word))
}

fn prompt_candidate(node: &Value) -> bool {
    prompt_input_name_for(node).is_some()
        && node
            .get("class_type")
            .and_then(|value| value.as_str())
            .map(|class_type| {
                let class_type = class_type.to_lowercase();
                ["text", "clip", "encode", "prompt", "string"].iter().any(|word| class_type.contains(word))
            })
            .unwrap_or(false)
}

fn explicit_prompt_entry(nodes: &serde_json::Map<String, Value>) -> Option<(String, &Value)> {
    nodes.iter().find(|(_, node)| {
        prompt_input_name_for(node).is_some()
            && !is_excluded_prompt(node)
            && ["user prompt", "positive prompt", "main prompt", "用户提示", "正向提示"]
                .iter()
                .any(|word| prompt_title(node).contains(word))
    }).map(|(id, node)| (id.clone(), node))
}

fn find_upstream_node(
    nodes: &serde_json::Map<String, Value>,
    start_id: Option<&str>,
    predicate: &dyn Fn(&Value) -> bool,
    visited: &mut std::collections::HashSet<String>,
) -> Option<String> {
    let start_id = start_id?;
    if visited.contains(start_id) {
        return None;
    }
    visited.insert(start_id.to_string());
    let node = nodes.get(start_id)?;
    if predicate(node) {
        return Some(start_id.to_string());
    }
    let inputs = node.get("inputs").and_then(|value| value.as_object())?;
    for value in inputs.values() {
        if let Some(linked) = linked_node_id(value) {
            if let Some(found) = find_upstream_node(nodes, Some(&linked), predicate, visited) {
                return Some(found);
            }
        }
    }
    None
}

/// 只保留从 SaveImage/PreviewImage 可达的节点链（对齐 Electron 版 pruneToImageOutputs）。
fn prune_to_image_outputs(nodes: &serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    let output_ids: Vec<String> = nodes
        .iter()
        .filter(|(_, node)| {
            let class_type = node.get("class_type").and_then(|value| value.as_str()).unwrap_or_default();
            (class_type.eq_ignore_ascii_case("saveimage") || class_type.eq_ignore_ascii_case("previewimage"))
                && node
                    .get("inputs")
                    .and_then(|value| value.as_object())
                    .map(|inputs| inputs.values().any(|value| linked_node_id(value).is_some()))
                    .unwrap_or(false)
        })
        .map(|(id, _)| id.clone())
        .collect();
    let mut keep: std::collections::HashSet<String> = std::collections::HashSet::new();
    fn visit(nodes: &serde_json::Map<String, Value>, id: &str, keep: &mut std::collections::HashSet<String>) {
        if keep.contains(id) {
            return;
        }
        let Some(node) = nodes.get(id) else { return };
        keep.insert(id.to_string());
        if let Some(inputs) = node.get("inputs").and_then(|value| value.as_object()) {
            for value in inputs.values() {
                if let Some(upstream) = linked_node_id(value) {
                    visit(nodes, &upstream, keep);
                }
            }
        }
    }
    output_ids.iter().for_each(|id| visit(nodes, id, &mut keep));
    nodes
        .iter()
        .filter(|(id, _)| keep.contains(*id))
        .map(|(id, node)| (id.clone(), node.clone()))
        .collect()
}

/// UI 格式优先转换，失败则按 API 格式解析（对齐 Electron 版 readWorkflow）。
fn read_workflow(value: &Value) -> Option<serde_json::Map<String, Value>> {
    if value.get("nodes").and_then(|value| value.as_array()).is_some() {
        if let Some(converted) = convert_ui_workflow(value) {
            if !converted.is_empty() {
                return Some(converted);
            }
        }
    }
    let candidate = value.get("prompt").filter(|prompt| prompt.is_object()).unwrap_or(value);
    extract_prompt_nodes(candidate)
}

/// API 格式工作流：直接抽取带 class_type/inputs 的节点（无效节点跳过而非整体失败）。
fn extract_prompt_nodes(value: &Value) -> Option<serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    let mut nodes = serde_json::Map::new();
    for (id, raw_node) in object {
        let Some(node) = raw_node.as_object() else { continue };
        let Some(class_type) = node.get("class_type").and_then(|value| value.as_str()) else { continue };
        let Some(inputs) = node.get("inputs").and_then(|value| value.as_object()) else { continue };
        nodes.insert(
            id.clone(),
            json!({ "class_type": class_type, "inputs": inputs, "_meta": node.get("_meta") }),
        );
    }
    if nodes.is_empty() {
        None
    } else {
        Some(nodes)
    }
}

#[derive(Clone)]
struct UiInput {
    name: Option<String>,
    link: Option<Value>,
    widget: bool,
}

#[derive(Clone)]
struct UiNode {
    id: String,
    node_type: String,
    title: Option<String>,
    mode: Option<i64>,
    inputs: Vec<UiInput>,
    widgets_values: Vec<Value>,
}

fn ui_nodes(value: &Value) -> Vec<UiNode> {
    let Some(array) = value.as_array() else { return Vec::new() };
    array
        .iter()
        .filter_map(|raw| {
            let node = raw.as_object()?;
            Some(UiNode {
                id: value_as_string(node.get("id")?)?,
                node_type: node.get("type")?.as_str()?.to_string(),
                title: node.get("title").and_then(|value| value.as_str()).map(str::to_string),
                mode: node.get("mode").and_then(|value| value.as_i64()),
                inputs: node
                    .get("inputs")
                    .and_then(|value| value.as_array())
                    .map(|inputs| {
                        inputs
                            .iter()
                            .filter_map(|input| {
                                let input = input.as_object()?;
                                Some(UiInput {
                                    name: input.get("name").and_then(|value| value.as_str()).map(str::to_string),
                                    link: input.get("link").cloned(),
                                    widget: input.get("widget").is_some(),
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
                widgets_values: match node.get("widgets_values") {
                    Some(Value::Array(values)) => values.clone(),
                    Some(other) => vec![other.clone()],
                    None => Vec::new(),
                },
            })
        })
        .collect()
}

struct UiLink {
    id: String,
    origin_id: String,
    origin_slot: i64,
    target_id: String,
    target_slot: i64,
}

fn ui_links(value: &Value) -> Vec<UiLink> {
    let Some(array) = value.as_array() else { return Vec::new() };
    array
        .iter()
        .filter_map(|raw| {
            if let Some(items) = raw.as_array() {
                if items.len() >= 5 {
                    return Some(UiLink {
                        id: value_as_string(&items[0])?,
                        origin_id: value_as_string(&items[1])?,
                        origin_slot: items[2].as_i64().unwrap_or(0),
                        target_id: value_as_string(&items[3])?,
                        target_slot: items[4].as_i64().unwrap_or(0),
                    });
                }
            }
            let item = raw.as_object()?;
            Some(UiLink {
                id: value_as_string(item.get("id")?)?,
                origin_id: value_as_string(item.get("origin_id")?)?,
                origin_slot: item.get("origin_slot").and_then(|value| value.as_i64()).unwrap_or(0),
                target_id: value_as_string(item.get("target_id")?)?,
                target_slot: item.get("target_slot").and_then(|value| value.as_i64()).unwrap_or(0),
            })
        })
        .collect()
}

/// UI 格式工作流（nodes/links/widgets_values，含子图 definitions）→ API 格式。
/// 完整移植 Electron 版 convertUiWorkflow：按输入名映射 widget 值、解析连线、展开子图。
fn convert_ui_workflow(value: &Value) -> Option<serde_json::Map<String, Value>> {
    let top_nodes = ui_nodes(value.get("nodes")?);
    if top_nodes.is_empty() {
        return None;
    }
    let top_links = ui_links(value.get("links").unwrap_or(&Value::Null));

    let mut definition_map: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    if let Some(subgraphs) = value.pointer("/definitions/subgraphs").and_then(|value| value.as_array()) {
        for subgraph in subgraphs {
            if let Some(id) = subgraph.get("id").and_then(value_as_string) {
                definition_map.insert(id, subgraph.clone());
            }
        }
    }

    let mut flat_nodes: Vec<UiNode> = Vec::new();
    let mut flat_links: Vec<UiLink> = Vec::new();
    let mut subgraph_outputs: std::collections::HashMap<String, std::collections::HashMap<i64, (String, i64)>> =
        std::collections::HashMap::new();
    let mut subgraph_inputs: std::collections::HashMap<String, std::collections::HashMap<i64, Vec<(String, i64, String)>>> =
        std::collections::HashMap::new();

    for node in &top_nodes {
        let Some(definition) = definition_map.get(&node.node_type) else {
            flat_nodes.push(node.clone());
            continue;
        };
        let prefix = format!("{}:", node.id);
        for mut inner in ui_nodes(definition.get("nodes").unwrap_or(&Value::Null)) {
            if inner.id.parse::<i64>().map(|id| id < 0).unwrap_or(false) {
                continue;
            }
            inner.id = format!("{prefix}{}", inner.id);
            for input in &mut inner.inputs {
                if let Some(link) = input.link.take() {
                    if !link.is_null() {
                        input.link = value_as_string(&link).map(|text| Value::String(format!("{prefix}{text}")));
                    }
                }
            }
            flat_nodes.push(inner);
        }
        let mut outputs: std::collections::HashMap<i64, (String, i64)> = std::collections::HashMap::new();
        let mut inputs: std::collections::HashMap<i64, Vec<(String, i64, String)>> = std::collections::HashMap::new();
        for link in ui_links(definition.get("links").unwrap_or(&Value::Null)) {
            if link.target_id == "-20" {
                outputs.insert(link.origin_slot, (format!("{prefix}{}", link.origin_id), link.origin_slot));
                continue;
            }
            if link.origin_id == "-10" {
                inputs
                    .entry(link.origin_slot)
                    .or_default()
                    .push((format!("{prefix}{}", link.target_id), link.target_slot, format!("{prefix}{}", link.id)));
                continue;
            }
            if link.target_id.parse::<i64>().map(|id| id < 0).unwrap_or(false) {
                continue;
            }
            flat_links.push(UiLink {
                id: format!("{prefix}{}", link.id),
                origin_id: format!("{prefix}{}", link.origin_id),
                origin_slot: link.origin_slot,
                target_id: format!("{prefix}{}", link.target_id),
                target_slot: link.target_slot,
            });
        }
        subgraph_outputs.insert(node.id.clone(), outputs);
        subgraph_inputs.insert(node.id.clone(), inputs);
    }

    for link in &top_links {
        let source = subgraph_outputs
            .get(&link.origin_id)
            .and_then(|map| map.get(&link.origin_slot))
            .cloned();
        let (origin_id, origin_slot) = match &source {
            Some((node_id, slot)) => (node_id.clone(), *slot),
            None => (link.origin_id.clone(), link.origin_slot),
        };
        let targets = subgraph_inputs
            .get(&link.target_id)
            .and_then(|map| map.get(&link.target_slot))
            .cloned();
        if let Some(targets) = targets {
            if !targets.is_empty() {
                for (node_id, slot, link_id) in targets {
                    flat_links.push(UiLink {
                        id: link_id,
                        origin_id: origin_id.clone(),
                        origin_slot,
                        target_id: node_id,
                        target_slot: slot,
                    });
                }
                continue;
            }
        }
        let target_is_subgraph = top_nodes
            .iter()
            .any(|node| node.id == link.target_id && definition_map.contains_key(&node.node_type));
        if target_is_subgraph {
            continue;
        }
        flat_links.push(UiLink {
            id: link.id.clone(),
            origin_id,
            origin_slot,
            target_id: link.target_id.clone(),
            target_slot: link.target_slot,
        });
    }

    let source_by_link: std::collections::HashMap<String, (String, i64)> = flat_links
        .iter()
        .map(|link| (link.id.clone(), (link.origin_id.clone(), link.origin_slot)))
        .collect();

    let skipped_types = ["primitivenode", "markdownnote", "note", "reroute"];
    let control_values = ["fixed", "randomize", "increment", "decrement"];
    let mut result = serde_json::Map::new();
    for node in &flat_nodes {
        if skipped_types.contains(&node.node_type.to_lowercase().as_str()) {
            continue;
        }
        if node.mode == Some(2) || node.mode == Some(4) {
            continue;
        }
        let mut inputs = serde_json::Map::new();
        let mut value_index = 0usize;
        for input in &node.inputs {
            let Some(name) = &input.name else { continue };
            let mut widget_value: Option<Value> = None;
            if input.widget {
                widget_value = node.widgets_values.get(value_index).cloned();
                value_index += 1;
                if name.to_lowercase().contains("seed") {
                    if let Some(next) = node.widgets_values.get(value_index).and_then(|value| value.as_str()) {
                        if control_values.contains(&next) {
                            value_index += 1;
                        }
                    }
                }
            }
            let source = input
                .link
                .as_ref()
                .filter(|link| !link.is_null())
                .and_then(|link| source_by_link.get(&value_as_string(link)?).cloned());
            if let Some((source_id, slot)) = source {
                let literal = flat_nodes
                    .iter()
                    .find(|candidate| candidate.id == source_id && candidate.node_type == "PrimitiveNode")
                    .and_then(|candidate| candidate.widgets_values.first().cloned());
                inputs.insert(
                    name.clone(),
                    match literal {
                        Some(literal) => literal,
                        None => json!([source_id, slot]),
                    },
                );
            } else if let Some(widget_value) = widget_value {
                inputs.insert(name.clone(), widget_value);
            }
        }
        result.insert(
            node.id.clone(),
            json!({
                "class_type": node.node_type,
                "inputs": inputs,
                "_meta": { "title": node.title.clone().unwrap_or_else(|| node.node_type.clone()) }
            }),
        );
    }
    if result.is_empty() {
        None
    } else {
        Some(result)
    }
}

#[tauri::command]
pub async fn comfy_discover_workflows() -> Result<Vec<Value>, String> {
    let data_root = std::env::var("STABILITY_MATRIX_DATA_ROOT")
        .unwrap_or_else(|_| "G:\\StabilityMatrix\\data".into());
    let search_roots = [
        PathBuf::from(&data_root).join("Packages").join("ComfyUI").join("user").join("default").join("workflows"),
        PathBuf::from(&data_root).join("Workflows"),
    ];
    let mut files: Vec<PathBuf> = Vec::new();
    for root in &search_roots {
        for file in collect_json_files(root, 0) {
            if !files.contains(&file) {
                files.push(file);
            }
        }
    }
    let mut workflows: Vec<Value> = Vec::new();
    for source_path in files {
        if let Ok(raw) = fs::read_to_string(&source_path) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                if let Some(workflow) = parse_workflow(&parsed, &source_path) {
                    workflows.push(workflow);
                }
            }
        }
    }
    workflows.sort_by(|left, right| {
        left.get("name")
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .cmp(right.get("name").and_then(|value| value.as_str()).unwrap_or_default())
    });
    Ok(workflows)
}

/// object_info 控件描述提取字符串选项（对齐 Electron stringOptions）。
/// 新版 COMBO 格式 ["COMBO", {"options": [...]}]：第 0 位是控件类型名，第 1 位才是带 options 的真货。
fn string_options(value: &Value) -> Vec<String> {
    let Some(array) = value.as_array() else { return Vec::new() };
    if let Some(config) = array.get(1).and_then(|value| value.as_object()) {
        if array.first().and_then(|value| value.as_str()).is_some() {
            if let Some(options) = config.get("options").and_then(|value| value.as_array()) {
                let from_options = string_options(&Value::Array(options.clone()));
                if !from_options.is_empty() {
                    return from_options;
                }
            }
        }
    }
    let direct: Vec<String> = array
        .iter()
        .filter_map(|value| value.as_str().map(str::to_string))
        .collect();
    if !direct.is_empty() {
        return direct;
    }
    for item in array {
        let nested = string_options(item);
        if !nested.is_empty() {
            return nested;
        }
    }
    Vec::new()
}

/// 从 object_info 响应中按输入名提取选项（required 优先于 optional，对齐 Electron inspectComfyWorkflow）。
fn object_info_options(info: &Value, node_class: &str, input_name: &str) -> Vec<String> {
    let schema = info.pointer(&format!("/{node_class}/input"));
    let Some(input) = schema else { return Vec::new() };
    let required = input.pointer("required").and_then(|value| value.as_object());
    let optional = input.pointer("optional").and_then(|value| value.as_object());
    let entry = required
        .and_then(|map| map.get(input_name))
        .or_else(|| optional.and_then(|map| map.get(input_name)));
    match entry {
        Some(entry) => string_options(entry),
        None => Vec::new(),
    }
}

fn model_folder(input_name: &str) -> &'static str {
    match input_name {
        "unet_name" | "diffusion_model" => "diffusion_models",
        _ => "checkpoints",
    }
}

#[tauri::command]
pub async fn comfy_inspect(base_url: String, workflow: Value) -> Result<Value, String> {
    let base = base_url.trim().trim_end_matches('/');
    // no_proxy：ComfyUI 是本地服务，不走环境变量代理（对齐 Electron fetch）。
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(4))
        .no_proxy()
        .build()
        .map_err(|error| error.to_string())?;

    // 连通性检查。
    match client.get(format!("{base}/system_stats")).send().await {
        Ok(response) if response.status().is_success() => {}
        Ok(response) => {
            return Ok(json!({
                "connected": false,
                "message": format!("ComfyUI 连接失败：HTTP {}", response.status()),
                "models": [],
                "aspectRatios": []
            }))
        }
        Err(_) => {
            return Ok(json!({
                "connected": false,
                "message": format!("无法连接 {base}，将在后台自动重试"),
                "models": [],
                "aspectRatios": []
            }))
        }
    }

    // 模型清单：读取模型加载节点的 object_info，失败则退而查 /models/{folder}（对齐 Electron inspectComfyWorkflow）。
    let model_node_class = workflow.get("modelNodeClass").and_then(|value| value.as_str()).unwrap_or("");
    let model_input_name = workflow.get("modelInputName").and_then(|value| value.as_str()).unwrap_or("");
    let default_model = workflow.get("defaultModel").and_then(|value| value.as_str()).unwrap_or_default().to_string();
    let mut models: Vec<String> = Vec::new();
    if !model_node_class.is_empty() {
        if let Ok(response) = client
            .get(format!("{base}/object_info/{}", urlencode(model_node_class)))
            .send()
            .await
        {
            if response.status().is_success() {
                if let Ok(info) = response.json::<Value>().await {
                    models = object_info_options(&info, model_node_class, model_input_name);
                }
            }
        }
    }
    if models.is_empty() {
        if let Ok(response) = client
            .get(format!("{base}/models/{}", model_folder(model_input_name)))
            .send()
            .await
        {
            if response.status().is_success() {
                if let Ok(list) = response.json::<Value>().await {
                    models = string_options(&list);
                }
            }
        }
    }
    if !default_model.is_empty() && !models.contains(&default_model) {
        models.insert(0, default_model.clone());
    }

    // 比例选项：先取工作流解析结果，再用 object_info 实时选项覆盖（对齐 Electron inspectComfyWorkflow）。
    let mut aspect_ratios: Vec<String> = workflow
        .get("aspectRatioOptions")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let aspect_node_class = workflow.get("aspectRatioNodeClass").and_then(|value| value.as_str()).unwrap_or("");
    let aspect_input_name = workflow.get("aspectRatioInputName").and_then(|value| value.as_str()).unwrap_or("");
    if !aspect_node_class.is_empty() && !aspect_input_name.is_empty() {
        // 比例选项属于增强信息，读取失败时继续使用工作流 JSON 中的配置。
        if let Ok(response) = client
            .get(format!("{base}/object_info/{}", urlencode(aspect_node_class)))
            .send()
            .await
        {
            if response.status().is_success() {
                if let Ok(info) = response.json::<Value>().await {
                    let discovered = object_info_options(&info, aspect_node_class, aspect_input_name);
                    if !discovered.is_empty() {
                        aspect_ratios = discovered;
                    }
                }
            }
        }
    }

    // 去重（保持顺序，对齐 Electron [...new Set(...)]）。
    let dedupe = |items: Vec<String>| -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        items.into_iter().filter(|item| !item.is_empty() && seen.insert(item.clone())).collect()
    };

    Ok(json!({
        "connected": true,
        "message": format!("已连接 ComfyUI，发现 {} 个可选模型", dedupe(models.clone()).len()),
        "models": dedupe(models),
        "aspectRatios": dedupe(aspect_ratios)
    }))
}

fn urlencode(value: &str) -> String {
    value.replace(' ', "%20")
}

#[tauri::command]
pub async fn comfy_free(state: tauri::State<'_, crate::state::AppState>, base_url: String) -> Result<bool, String> {
    if state.active_image_request.lock().unwrap().is_some() {
        return Err("当前图片仍在生成，请先停止或等待完成".into());
    }
    let base = base_url.trim().trim_end_matches('/');
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap_or_default();
    // ComfyUI 的 /free 端点释放显存（对齐 Electron：unload_models + free_memory 同发）。
    let _ = client
        .post(format!("{base}/free"))
        .json(&json!({ "unload_models": true, "free_memory": true }))
        .send()
        .await;
    Ok(true)
}