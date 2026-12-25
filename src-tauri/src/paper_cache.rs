// 论文 PDF 缓存（对齐 Electron 版 paper-cache.ts）：fetch_webpage 命中 PDF 时解析文本落盘，
// grep 直接检索缓存目录返回页码/行号/上下文。TTL 60 分钟，目录在系统临时区。
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub const PAPER_CACHE_TTL_MS: u128 = 60 * 60 * 1000;
const MAX_PDF_BYTES: usize = 50 * 1024 * 1024;
const MAX_EXTRACTED_CHARACTERS: usize = 6_000_000;
const PAPER_CACHE_DIRECTORY_NAME: &str = "star-companion-paper-cache";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperCacheRecord {
    pub cache_id: String,
    pub title: String,
    pub source_url: String,
    pub created_at: u128,
    pub expires_at: u128,
    pub pages: u64,
    pub characters: usize,
    pub truncated: bool,
    pub text_file: String,
}

pub fn paper_cache_directory() -> PathBuf {
    std::env::temp_dir().join(PAPER_CACHE_DIRECTORY_NAME)
}

pub fn web_cache_directory() -> PathBuf {
    std::env::temp_dir().join("star-companion-web-cache")
}

fn metadata_path(root: &Path, cache_id: &str) -> PathBuf {
    root.join(format!("{cache_id}.json"))
}

fn text_path(root: &Path, cache_id: &str) -> PathBuf {
    root.join(format!("{cache_id}.txt"))
}

fn cache_id_for_url(url: &str) -> String {
    let digest = Sha256::digest(url.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..24].to_string()
}

fn title_from_metadata(title: Option<String>, title_hint: &str) -> String {
    let from_meta = title.unwrap_or_default();
    let trimmed = from_meta.trim().to_string();
    if !trimmed.is_empty() {
        return trimmed;
    }
    let hint = title_hint.trim();
    if !hint.is_empty() {
        return hint.to_string();
    }
    "未命名论文".to_string()
}

fn normalize_extracted_text(value: &str) -> String {
    value
        .replace('\u{0}', "")
        .lines()
        .map(|line| line.trim_end_matches([' ', '\t']))
        .collect::<Vec<_>>()
        .join("\n")
        .replace("\n\n\n\n", "\n\n\n")
        .trim()
        .to_string()
}

/// 响应是否指向 PDF（对齐 isPdfWebResponse）：content-type / content-disposition / URL 后缀三路判定。
pub fn is_pdf_web_response(
    content_type: &str,
    disposition: &str,
    final_url: &str,
    requested_url: &str,
) -> bool {
    let content_type = content_type.to_lowercase();
    let disposition = disposition.to_lowercase();
    let pathname = reqwest::Url::parse(final_url)
        .or_else(|_| reqwest::Url::parse(requested_url))
        .map(|url| url.path().to_lowercase())
        .unwrap_or_else(|_| requested_url.to_lowercase());
    content_type.contains("application/pdf")
        || disposition.contains(".pdf")
        || pathname.ends_with(".pdf")
}

/// 解析 PDF：pdf-extract 出全文，lopdf 出页数与标题元数据。
fn parse_pdf(data: &[u8]) -> Result<(String, u64, Option<String>), String> {
    let text = pdf_extract::extract_text_from_mem(data).map_err(|error| error.to_string())?;
    let document = lopdf::Document::load_mem(data).ok();
    let pages = document.as_ref().map(|doc| doc.get_pages().len() as u64).unwrap_or(0);
    // lopdf 0.34 没有 metadata API：trailer → Info 字典 → Title 手工解。
    let title = document.as_ref().and_then(|doc| {
        let info_id = doc.trailer.get(b"Info").ok()?.as_reference().ok()?;
        let info = doc.get_object(info_id).ok()?.as_dict().ok()?;
        let title_object = info.get(b"Title").ok()?;
        lopdf::decode_text_string(title_object).ok()
    });
    Ok((text, pages, title))
}

fn read_record(root: &Path, cache_id: &str) -> Option<PaperCacheRecord> {
    let raw = std::fs::read_to_string(metadata_path(root, cache_id)).ok()?;
    let record: PaperCacheRecord = serde_json::from_str(&raw).ok()?;
    if record.expires_at <= crate::state::now_ms() {
        return None;
    }
    if !text_path(root, cache_id).exists() {
        return None;
    }
    Some(record)
}

/// 清理过期缓存（对齐 cleanupExpiredPaperCache）：损坏元数据连同配对文本一并删除。
pub fn cleanup_expired_paper_cache(root: &Path) {
    let _ = std::fs::create_dir_all(root);
    let Ok(entries) = std::fs::read_dir(root) else { return };
    let now = crate::state::now_ms();
    for entry in entries.filter_map(|entry| entry.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") {
            continue;
        }
        let cache_id = &name[..name.len() - 5];
        let expired = match std::fs::read_to_string(entry.path()) {
            Ok(raw) => match serde_json::from_str::<PaperCacheRecord>(&raw) {
                Ok(record) => record.expires_at <= now,
                Err(_) => true,
            },
            Err(_) => true,
        };
        if expired {
            let _ = std::fs::remove_file(metadata_path(root, cache_id));
            let _ = std::fs::remove_file(text_path(root, cache_id));
        }
    }
}

/// 缓存一份 PDF 响应（对齐 cachePdfResponse）：命中缓存直接返回，否则解析落盘。
pub fn cache_pdf_response(
    data: &[u8],
    final_url: &str,
    _requested_url: &str,
    title_hint: &str,
) -> Result<PaperCacheRecord, String> {
    let root = paper_cache_directory();
    cleanup_expired_paper_cache(&root);
    if data.len() > MAX_PDF_BYTES {
        return Err(format!("PDF 文件超过 {}MB 安全上限", MAX_PDF_BYTES / 1024 / 1024));
    }
    let cache_id = cache_id_for_url(final_url);
    if let Some(record) = read_record(&root, &cache_id) {
        return Ok(record);
    }
    let (raw_text, pages, title) = parse_pdf(data)?;
    let normalized = normalize_extracted_text(&raw_text);
    if normalized.chars().count() < 80 {
        return Err("PDF 没有可检索文本层，可能属于扫描版；当前需要 OCR 才能识别".into());
    }
    let truncated = normalized.chars().count() > MAX_EXTRACTED_CHARACTERS;
    let body: String = normalized.chars().take(MAX_EXTRACTED_CHARACTERS).collect();
    let body_characters = body.chars().count();
    let created_at = crate::state::now_ms();
    let expires_at = created_at + PAPER_CACHE_TTL_MS;
    let title = title_from_metadata(title, title_hint);
    let content = [
        format!("论文标题：{title}"),
        format!("来源地址：{final_url}"),
        format!("缓存编号：{cache_id}"),
        format!("缓存过期：{}", iso_timestamp(expires_at)),
        format!("PDF 页数：{pages}"),
        String::new(),
        body,
        if truncated { "\n[本地论文文本达到缓存字符上限，后续内容未写入]".into() } else { String::new() },
    ]
    .into_iter()
    .filter(|line| !line.is_empty())
    .collect::<Vec<_>>()
    .join("\n");
    let record = PaperCacheRecord {
        cache_id: cache_id.clone(),
        title,
        source_url: final_url.to_string(),
        created_at,
        expires_at,
        pages,
        characters: body_characters,
        truncated,
        text_file: format!("{cache_id}.txt"),
    };
    let _ = std::fs::create_dir_all(&root);
    std::fs::write(text_path(&root, &cache_id), content.as_bytes())
        .map_err(|error| error.to_string())?;
    std::fs::write(
        metadata_path(&root, &cache_id),
        serde_json::to_string_pretty(&record).unwrap_or_default(),
    )
    .map_err(|error| error.to_string())?;
    Ok(record)
}

fn records_by_id(root: &Path) -> Vec<PaperCacheRecord> {
    let mut records = Vec::new();
    let Ok(entries) = std::fs::read_dir(root) else { return records };
    for entry in entries.filter_map(|entry| entry.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") {
            continue;
        }
        let cache_id = &name[..name.len() - 5];
        if let Some(record) = read_record(root, cache_id) {
            records.push(record);
        }
    }
    records
}

/// 从行号向上找最近的页码标记（对齐 pageAtLine）。
fn page_at_line(lines: &[&str], line: usize) -> Option<u64> {
    let pattern = regex::Regex::new(r"^===== PDF 第 (\d+) 页 =====$").unwrap();
    for index in (0..lines.len().min(line)).rev() {
        if let Some(captures) = pattern.captures(lines[index]) {
            return captures.get(1).and_then(|value| value.as_str().parse().ok());
        }
    }
    None
}

/// 在论文缓存里检索（对齐 searchPaperCache）：复用 files 的搜索内核，命中行带上下文。
pub async fn search_paper_cache(query: &str, limit: usize) -> Vec<Value> {
    let root = paper_cache_directory();
    cleanup_expired_paper_cache(&root);
    let records = records_by_id(&root);
    if records.is_empty() {
        return Vec::new();
    }
    let limit = limit.clamp(1, 80);
    let matches = crate::files::files_search_scoped(root.to_string_lossy().as_ref(), query, Some(false), None, 1)
        .await
        .unwrap_or_default();
    let mut lines_by_cache: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    let mut output = Vec::new();
    for match_item in matches.into_iter().take(limit) {
        let path = match_item.get("path").and_then(Value::as_str).unwrap_or_default();
        let cache_id = Path::new(path)
            .file_stem()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        let Some(record) = records.iter().find(|item| item.cache_id == cache_id) else { continue };
        let line = match_item.get("line").and_then(Value::as_u64).unwrap_or(1) as usize;
        let lines = lines_by_cache.entry(cache_id.clone()).or_insert_with(|| {
            std::fs::read_to_string(text_path(&root, &cache_id))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        });
        let start = line.saturating_sub(6);
        let end = (line + 5).min(lines.len());
        let context: Vec<String> = lines[start..end]
            .iter()
            .enumerate()
            .map(|(offset, text)| format!("{} | {text}", start + offset + 1))
            .collect();
        output.push(json!({
            "cacheId": cache_id,
            "title": record.title,
            "sourceUrl": record.source_url,
            "page": page_at_line(&lines.iter().map(String::as_str).collect::<Vec<_>>(), line),
            "line": line,
            "preview": match_item.get("preview").and_then(Value::as_str).unwrap_or_default(),
            "context": context.join("\n"),
            "expiresAt": record.expires_at
        }));
    }
    output
}

/// 读取缓存全文（对齐 readPaperCacheText）。
#[allow(dead_code)]
pub fn read_paper_cache_text(cache_id: &str) -> Result<String, String> {
    let cache_id = cache_id.trim();
    let valid = cache_id.len() == 24 && cache_id.chars().all(|c| c.is_ascii_hexdigit());
    if !valid {
        return Err("论文缓存路径无效".into());
    }
    let root = paper_cache_directory();
    cleanup_expired_paper_cache(&root);
    let record = read_record(&root, cache_id).ok_or("论文缓存不存在或已超过 60 分钟有效期")?;
    std::fs::read_to_string(text_path(&root, &record.cache_id)).map_err(|error| error.to_string())
}

/// 缓存摘要（对齐 formatPaperCacheSummary）：正文不直接进上下文，引导模型用 grep 检索。
pub fn format_paper_cache_summary(record: &PaperCacheRecord) -> String {
    [
        format!("标题：{}", record.title),
        format!("地址：{}", record.source_url),
        "来源类型：论文 PDF".to_string(),
        format!("PDF 页数：{}", record.pages),
        format!("本地缓存编号：{}", record.cache_id),
        format!("缓存文本字符数：{}", record.characters),
        format!("缓存有效期：{}", iso_timestamp(record.expires_at)),
        "正文未直接放入模型上下文。请调用 grep 检索论文关键词；grep 会自动返回本地论文缓存中的页码、行号和相关上下文。".to_string(),
    ]
    .join("\n")
}

/// UTC+8 的 ISO 风格时间戳（对齐 zh-CN toLocaleString 的关键信息）。
pub fn iso_timestamp(millis: u128) -> String {
    let seconds = (millis / 1000) as i64 + 8 * 3600;
    let days = seconds.div_euclid(86_400);
    let rest = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{:02}-{:02}T{:02}:{:02}:{:02}",
        month,
        day,
        rest / 3600,
        (rest % 3600) / 60,
        rest % 60
    )
}

/// Howard Hinnant civil_from_days：天数 → 公历日期。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * shifted_month + 2) / 5 + 1) as u32;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 } as u32;
    (year + if month <= 2 { 1 } else { 0 }, month, day)
}