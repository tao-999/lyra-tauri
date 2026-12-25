// 网页搜索与抓取子系统（对齐 Electron 版 web-tools.ts）：搜索入口、结果排行、
// 正文抓取/解析、站点黑名单与内存缓存。agent/chat 循环只通过导出的入口与之交互。
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use serde_json::{Value, json};

use crate::paper_cache;

const WEB_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36";
const BLOCKED_PAGE_PATTERN: &str = r"(?i)captcha|verify you are human|access denied|enable javascript|登录后继续|请完成验证|安全验证|访问过于频繁|人机验证|验证码";

// ── HTML → 文本（对齐 htmlToText / stripHtmlNoise / decodeHtml）──────────────

fn decode_html(value: &str) -> String {
    let named = regex::Regex::new(r"&([a-zA-Z]+);").unwrap();
    let numeric = regex::Regex::new(r"&#(x?)([0-9a-fA-F]+);").unwrap();
    let mut text = numeric
        .replace_all(value, |caps: &regex::Captures| {
            let radix = if caps.get(1).map(|value| value.as_str()) == Some("x") { 16 } else { 10 };
            u32::from_str_radix(caps.get(2).unwrap().as_str(), radix)
                .ok()
                .and_then(char::from_u32)
                .map(|value| value.to_string())
                .unwrap_or_else(|| caps[0].to_string())
        })
        .to_string();
    text = named
        .replace_all(&text, |caps: &regex::Captures| match caps[1].to_lowercase().as_str() {
            "amp" => "&".into(),
            "lt" => "<".into(),
            "gt" => ">".into(),
            "quot" => "\"".into(),
            "apos" => "'".into(),
            "nbsp" => " ".into(),
            _ => caps[0].to_string(),
        })
        .to_string();
    text
}

fn strip_html_noise(html: &str) -> String {
    let comment = regex::Regex::new(r"(?s)<!--.*?-->").unwrap();
    // 反向引用 \1 在 regex crate 里不支持，按标签名展开（对齐 Electron 版 JS regex）。
    let scripts = regex::Regex::new(r"(?si)<(?:script|style|noscript|svg|template|canvas|iframe)[^>]*>.*?</(?:script|style|noscript|svg|template|canvas|iframe)\s*>").unwrap();
    let chrome = regex::Regex::new(r"(?si)<(?:nav|aside|form|button|select|header|footer)[^>]*>.*?</(?:nav|aside|form|button|select|header|footer)\s*>").unwrap();
    let text = comment.replace_all(html, " ").to_string();
    let text = scripts.replace_all(&text, " ").to_string();
    chrome.replace_all(&text, " ").to_string()
}

fn html_to_text(html: &str) -> String {
    let block_close = regex::Regex::new(r"(?i)</(p|div|article|section|main|header|footer|h[1-6]|li|tr|pre|blockquote)>").unwrap();
    let br = regex::Regex::new(r"(?i)<br\s*/?>").unwrap();
    let tag = regex::Regex::new(r"<[^>]+>").unwrap();
    let spaces = regex::Regex::new(r"[ \t]+").unwrap();
    let leading = regex::Regex::new(r"\n[ \t]+").unwrap();
    let blank = regex::Regex::new(r"\n{3,}").unwrap();
    let text = decode_html(
        &tag
            .replace_all(&br.replace_all(&block_close.replace_all(html, "\n").to_string(), "\n"), " ")
            .to_string(),
    );
    let spaced: String = spaces.replace_all(&text.replace('\u{a0}', " "), " ").to_string();
    let collapsed = leading.replace_all(&spaced, "\n");
    blank
        .replace_all(&collapsed, "\n\n")
        .trim()
        .to_string()
}

/// 正文抽取（对齐 htmlDocumentToText）：优先 article/main 与带内容语义的 section/div，
/// meta description 去重后拼接。
fn html_document_to_text(html: &str) -> String {
    let cleaned = strip_html_noise(html);
    let mut candidates: Vec<String> = Vec::new();
    let patterns = [
        r"(?si)<(?:article|main)[^>]*>.*?</(?:article|main)\s*>",
        r#"(?si)<section[^>]*(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|entry|lemma|markdown|body|main|wiki)[^"']*["'][^>]*>.*?</section\s*>"#,
        r#"(?si)<div[^>]*(?:id|class)\s*=\s*["'][^"']*(?:content|article|post|entry|lemma|markdown|body|main|wiki)[^"']*["'][^>]*>.*?</div\s*>"#,
    ];
    for pattern in patterns {
        let regex = regex::Regex::new(pattern).unwrap();
        for captures in regex.captures_iter(&cleaned) {
            let text_content = html_to_text(captures.get(0).map(|value| value.as_str()).unwrap_or_default());
            if text_content.chars().count() >= 120 {
                candidates.push(text_content);
            }
        }
    }
    let description = extract_meta_description(html);
    let fallback = html_to_text(&cleaned);
    let mut best = candidates
        .into_iter()
        .max_by_key(|item| item.chars().count())
        .unwrap_or(fallback);
    if !description.trim().is_empty() && !best.contains(description.trim()) {
        best = format!("{description}\n\n{best}");
    }
    best.trim().to_string()
}

fn html_attribute(tag: &str, name: &str) -> String {
    let pattern = regex::Regex::new(&format!(r#"(?i){name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#)).unwrap();
    pattern
        .captures(tag)
        .map(|caps| decode_html(caps.get(1).or_else(|| caps.get(2)).or_else(|| caps.get(3)).map(|value| value.as_str()).unwrap_or_default()).trim().to_string())
        .unwrap_or_default()
}

fn extract_meta_description(html: &str) -> String {
    let meta = regex::Regex::new(r"(?i)<meta\b[^>]*>").unwrap();
    for captures in meta.captures_iter(html) {
        let tag = captures.get(0).map(|value| value.as_str()).unwrap_or_default();
        let name = html_attribute(tag, "name").to_lowercase();
        let property = html_attribute(tag, "property").to_lowercase();
        if ["description", "og:description", "twitter:description"].contains(&name.as_str())
            || ["description", "og:description", "twitter:description"].contains(&property.as_str())
        {
            let content = html_attribute(tag, "content");
            if !content.is_empty() {
                return content;
            }
        }
    }
    String::new()
}

// ── 响应读取与字符集解码（对齐 readResponseText / decodeBytes）───────────────

fn normalize_charset(value: Option<&str>) -> Option<String> {
    let charset = value?.trim().trim_matches(['"', '\'']).to_lowercase();
    if charset.is_empty() {
        return None;
    }
    if regex::Regex::new(r"(?i)^(?:gb2312|gb_2312|gbk|gb18030)$").unwrap().is_match(&charset) {
        return Some("gb18030".into());
    }
    if regex::Regex::new(r"(?i)^(?:utf8|utf-8)$").unwrap().is_match(&charset) {
        return Some("utf-8".into());
    }
    Some(charset)
}

fn decode_bytes(bytes: &[u8], declared_charset: Option<&str>) -> String {
    let preview = String::from_utf8_lossy(&bytes[..bytes.len().min(8192)]).to_string();
    let meta_pattern = regex::Regex::new(r#"(?i)<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)"#).unwrap();
    let meta_content = regex::Regex::new(r#"(?i)<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"';\s]+)"#).unwrap();
    let meta_charset = meta_pattern
        .captures(&preview)
        .or_else(|| meta_content.captures(&preview))
        .and_then(|caps| caps.get(1))
        .map(|value| value.as_str());
    let mut candidates: Vec<String> = Vec::new();
    for item in [normalize_charset(declared_charset), normalize_charset(meta_charset), Some("utf-8".into()), Some("gb18030".into()), Some("windows-1252".into())] {
        if let Some(item) = item.filter(|value| !candidates.contains(value)) {
            candidates.push(item);
        }
    }
    let mut best = String::new();
    let mut best_badness = usize::MAX;
    for charset in &candidates {
        let decoded = match charset.as_str() {
            "utf-8" => Some(String::from_utf8_lossy(bytes).to_string()),
            "gb18030" | "gbk" | "gb2312" => {
                let (cow, _, _) = encoding_rs::GBK.decode(bytes);
                Some(cow.to_string())
            }
            "windows-1252" => {
                let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(bytes);
                Some(cow.to_string())
            }
            _ => None,
        };
        let Some(decoded) = decoded else { continue };
        let badness = decoded.matches('\u{fffd}').count();
        if badness < best_badness {
            best = decoded;
            best_badness = badness;
        }
        if badness == 0 {
            return best;
        }
    }
    if best.is_empty() {
        String::from_utf8_lossy(bytes).to_string()
    } else {
        best
    }
}

/// 有界读取响应体（对齐 readResponseText，默认 2MB）。
async fn read_response_text(response: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let declared_charset = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| regex::Regex::new(r#"(?i)charset\s*=\s*["']?([^;'"\s]+)"#).unwrap().captures(value))
        .and_then(|caps| caps.get(1))
        .map(|value| value.as_str().to_string());
    let mut bytes = response.bytes().await.map_err(|error| error.to_string())?.to_vec();
    if bytes.len() > max_bytes {
        bytes.truncate(max_bytes);
    }
    Ok(decode_bytes(&bytes, declared_charset.as_deref()))
}

// ── URL 校验与规范化（对齐 assertPublicWebUrl / canonicalWebUrl）─────────────

fn assert_public_web_url(value: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(value.trim()).map_err(|error| format!("URL 无效：{error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅支持 HTTP 与 HTTPS 网页".into());
    }
    let hostname = url.host_str().unwrap_or_default().to_lowercase();
    let private_host = hostname == "localhost"
        || hostname == "::1"
        || hostname == "0.0.0.0"
        || hostname.ends_with(".local")
        || hostname.starts_with("127.")
        || hostname.starts_with("10.")
        || hostname.starts_with("192.168.")
        || hostname.starts_with("169.254.")
        || regex::Regex::new(r"^172\.(1[6-9]|2\d|3[01])\.").unwrap().is_match(&hostname);
    if private_host {
        return Err("网页工具禁止访问本机或局域网地址".into());
    }
    Ok(url)
}

fn canonical_web_url(value: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(value) else {
        return value.split('#').next().unwrap_or(value).to_string();
    };
    url.set_fragment(None);
    let tracking = regex::Regex::new(r"(?i)^(?:utm_|spm$|from$|ref$|source$|share_|campaign$)").unwrap();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !tracking.is_match(key))
        .map(|(key, value)| (key.to_string(), value.to_string()))
        .collect();
    {
        let mut pairs = url.query_pairs_mut();
        pairs.clear();
        for (key, value) in kept {
            pairs.append_pair(&key, &value);
        }
    }
    if url.path().len() > 1 {
        let trimmed = url.path().trim_end_matches('/').to_string();
        url.set_path(&trimmed);
    }
    url.to_string()
}

fn web_hostname_of(url_value: &str) -> Option<String> {
    reqwest::Url::parse(url_value)
        .ok()
        .and_then(|url| url.host_str().map(str::to_lowercase))
        .map(|host| host.trim_start_matches("www.").to_string())
        .filter(|host| !host.is_empty())
}

fn normalize_search_url(raw_value: &str) -> String {
    let decoded = decode_html(raw_value);
    let Ok(url) = reqwest::Url::parse(&decoded) else {
        return decoded;
    };
    let host = url.host_str().unwrap_or_default();
    if host.ends_with("duckduckgo.com") {
        if let Some(target) = url.query_pairs().find(|(key, _)| key == "uddg").map(|(_, value)| value.to_string()) {
            return target;
        }
    }
    if host.ends_with("google.com") && url.path() == "/url" {
        for key in ["q", "url"] {
            if let Some(target) = url.query_pairs().find(|(name, _)| name == key).map(|(_, value)| value.to_string()) {
                return target;
            }
        }
    }
    if host.ends_with("bing.com") && url.path().starts_with("/ck/a") {
        if let Some(encoded) = url.query_pairs().find(|(key, _)| key == "u").map(|(_, value)| value.to_string()) {
            if encoded.starts_with("a1") {
                let payload = encoded.trim_start_matches("a1");
                if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload) {
                    return String::from_utf8_lossy(&bytes).to_string();
                }
            }
        }
    }
    url.to_string()
}

// ── 来源分类与站点限定（对齐 webSourceKind / requestedWebHosts）──────────────

pub fn web_source_kind(value: &str) -> &'static str {
    let Ok(url) = reqwest::Url::parse(value) else { return "网页" };
    let host = url.host_str().unwrap_or_default().to_lowercase();
    if host.contains("baike.baidu.com") || host.contains("wikipedia.org") || host.contains("britannica.com") {
        "百科"
    } else if host.contains("reddit.com") || host.contains("zhihu.com") || host.contains("quora.com") {
        "社区讨论"
    } else if host.contains("gov.") || host.ends_with(".gov") || host.contains("edu.") || host.ends_with(".edu") {
        "机构来源"
    } else {
        "独立网页"
    }
}

fn source_mode_score(url_value: &str, mode: &str) -> i32 {
    let kind = web_source_kind(url_value);
    // 全模式并发后，mode 仍影响排序权重：百科类站点在所有模式都给正分
    // （Bing 拆词返回字典页时，百科候选靠这个分冒头）；mode 指定时再叠
    // 加该模式的偏好分。
    let kind_bonus = match kind {
        "百科" => 8,
        "机构来源" => 6,
        "社区讨论" => 2,
        _ => 0,
    };
    let mode_bonus = if mode == "encyclopedia" {
        if kind == "百科" { 16 } else { -4 }
    } else if mode == "community" {
        if kind == "社区讨论" { 16 } else { -4 }
    } else if mode == "news" {
        let host = reqwest::Url::parse(url_value)
            .map(|url| url.host_str().unwrap_or_default().to_lowercase())
            .unwrap_or_default();
        if regex::Regex::new(r"(?i)(?:news|reuters|apnews|bbc|cnn|xinhuanet|people|cctv)").unwrap().is_match(&host) { 10 } else { 0 }
    } else {
        0
    };
    kind_bonus + mode_bonus
}

fn normalize_web_hosts(hosts: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    hosts
        .iter()
        .map(|host| host.trim().to_lowercase())
        .filter_map(|host| {
            let stripped = host.trim_start_matches("www.");
            if stripped.is_empty() { None } else { Some(stripped.to_string()) }
        })
        .filter(|host| seen.insert(host.clone()))
        .collect()
}

fn web_host_allowed(url_value: &str, allowed_hosts: &[String]) -> bool {
    if allowed_hosts.is_empty() {
        return true;
    }
    let Ok(url) = reqwest::Url::parse(url_value) else { return false };
    let hostname = url.host_str().unwrap_or_default().to_lowercase();
    let hostname = hostname.trim_start_matches("www.");
    allowed_hosts.iter().any(|host| hostname == host || hostname.ends_with(&format!(".{host}")))
}

fn assert_web_host_allowed(url_value: &str, allowed_hosts: &[String]) -> Result<(), String> {
    if web_host_allowed(url_value, allowed_hosts) {
        return Ok(());
    }
    Err(format!("用户已限定网页来源，只允许访问：{}", allowed_hosts.join("、")))
}

/// 从用户消息里提取限定域名（对齐 requestedWebHosts）：URL、site: 指令、裸域名与命名站点。
pub fn requested_web_hosts(value: &str) -> Vec<String> {
    let mut hosts: Vec<String> = Vec::new();
    for pattern in [
        r#"(?i)https?://[^\s<>"']+"#,
        r"(?i)\bsite:([a-z0-9.-]+\.[a-z]{2,})\b",
        r"(?i)\b((?:[a-z0-9-]+\.)+(?:com|org|net|io|cn|tv|gg|dev|app|co|me))\b",
    ] {
        let regex = regex::Regex::new(pattern).unwrap();
        for captures in regex.captures_iter(value) {
            let raw = if pattern.starts_with("(?i)https") {
                reqwest::Url::parse(captures.get(0).map(|value| value.as_str()).unwrap_or_default())
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_string))
            } else {
                captures.get(1).map(|value| value.as_str().to_lowercase())
            };
            if let Some(host) = raw.filter(|host| !host.is_empty()) {
                hosts.push(host);
            }
        }
    }
    let scope_prefix = r"(?:只查|仅查|限定|指定|访问|打开|读取|抓取|从|在|搜索|查询|查找|看看|查看)";
    let scope_suffix = r"(?:官网|网站|站点|页面|链接|网址|商城|商店|社区|词条|条目|内容|仓库|视频|专栏|上|里|内|站内)";
    let named_sources: [(&str, &[&str]); 10] = [
        (r"\bsteam\b|蒸汽平台", &["steampowered.com", "steamcommunity.com"]),
        (r"\bgithub\b", &["github.com"]),
        (r"\breddit\b", &["reddit.com"]),
        (r"\bwikipedia\b|维基百科", &["wikipedia.org"]),
        ("百度百科", &["baike.baidu.com"]),
        ("知乎|\\bzhihu\\b", &["zhihu.com"]),
        ("哔哩哔哩|\\bbilibili\\b", &["bilibili.com"]),
        (r"\byoutube\b|油管", &["youtube.com"]),
        (r"\bepic\b", &["epicgames.com"]),
        (r"\bitch\.io\b", &["itch.io"]),
    ];
    for (aliases, source_hosts) in named_sources {
        let alias = format!("(?:{aliases})");
        let pattern = regex::Regex::new(&format!(r"(?i){scope_prefix}.{{0,12}}{alias}|{alias}.{{0,12}}{scope_suffix}")).unwrap();
        if pattern.is_match(value) {
            hosts.extend(source_hosts.iter().map(|host| host.to_string()));
        }
    }
    normalize_web_hosts(&hosts)
}

// ── 搜索端点与解析（对齐 parseBing*/parseDuck/parseWikipedia）────────────────

#[derive(Clone)]
struct WebSearchResult {
    title: String,
    url: String,
    snippet: String,
    source_rank: Option<usize>,
}

struct WebSearchEndpoint {
    label: &'static str,
    url: String,
    kind: EndpointKind,
}

#[derive(Clone, Copy)]
enum EndpointKind {
    BingHtml,
    BingRss,
    DuckHtml,
    Wikipedia(&'static str),
}

#[allow(dead_code)]
struct WebSearchProbe {
    ok: bool,
    label: &'static str,
    url: String,
    status: u16,
    duration_ms: u128,
    count: usize,
    results: Vec<WebSearchResult>,
    error: String,
}

fn parse_bing_results(html: &str, limit: usize) -> Vec<WebSearchResult> {
    let mut results = Vec::new();
    let blocks = regex::Regex::new(r#"(?s)<li[^>]*class=(?:"[^"]*\bb_algo\b[^"]*"|'[^']*\bb_algo\b[^']*')[^>]*>.*?</li\s*>"#).unwrap();
    let fallback_link = regex::Regex::new(r#"(?s)<h2[^>]*>.*?<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>(.*?)</a>.*?</h2\s*>"#).unwrap();
    let link_pattern = regex::Regex::new(r#"(?s)(?:<h2[^>]*>.*?<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>(.*?)</a>|<a[^>]+href=(?:"([^"]+)"|'([^']+)')[^>]*>(.*?)</a>)"#).unwrap();
    let snippet_pattern = regex::Regex::new(r"(?s)<p[^>]*>(.*?)</p\s*>").unwrap();
    let blocks: Vec<String> = blocks
        .captures_iter(html)
        .map(|caps| caps.get(0).map(|value| value.as_str()).unwrap_or_default().to_string())
        .collect();
    let blocks: Vec<String> = if !blocks.is_empty() {
        blocks
    } else {
        fallback_link
            .captures_iter(html)
            .map(|caps| format!(r#"<a href="{}">{}</a>"#, caps.get(1).or_else(|| caps.get(2)).map(|value| value.as_str()).unwrap_or_default(), caps.get(3).map(|value| value.as_str()).unwrap_or_default()))
            .collect()
    };
    for block in &blocks {
        let Some(captures) = link_pattern.captures(block) else { continue };
        let href = captures.get(1).or_else(|| captures.get(2)).or_else(|| captures.get(4)).or_else(|| captures.get(5));
        let title_html = captures.get(3).or_else(|| captures.get(6));
        let Some(href) = href else { continue };
        let snippet = snippet_pattern.captures(block).and_then(|caps| caps.get(1)).map(|value| html_to_text(value.as_str()));
        results.push(WebSearchResult {
            title: html_to_text(title_html.map(|value| value.as_str()).unwrap_or_default()),
            url: normalize_search_url(href.as_str()),
            snippet: snippet.unwrap_or_default(),
            source_rank: None,
        });
        if results.len() >= limit {
            break;
        }
    }
    results
}

fn parse_duck_results(html: &str, limit: usize) -> Vec<WebSearchResult> {
    let links = regex::Regex::new(r#"(?s)<a[^>]*class=(?:"[^"]*result__a[^"]*"|'[^']*result__a[^']*')[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>(.*?)</a\s*>"#).unwrap();
    let snippets = regex::Regex::new(r#"(?s)<(?:a|div)[^>]*class=(?:"[^"]*result__snippet[^"]*"|'[^']*result__snippet[^']*')[^>]*>(.*?)</"#).unwrap();
    let snippet_list: Vec<String> = snippets
        .captures_iter(html)
        .map(|caps| caps.get(1).map(|value| value.as_str()).unwrap_or_default().to_string())
        .collect();
    links
        .captures_iter(html)
        .take(limit)
        .enumerate()
        .map(|(index, captures)| WebSearchResult {
            title: html_to_text(captures.get(3).map(|value| value.as_str()).unwrap_or_default()),
            url: normalize_search_url(captures.get(1).or_else(|| captures.get(2)).map(|value| value.as_str()).unwrap_or_default()),
            snippet: snippet_list.get(index).map(|value| html_to_text(value)).unwrap_or_default(),
            source_rank: None,
        })
        .collect()
}

fn parse_bing_rss_results(xml: &str, limit: usize) -> Vec<WebSearchResult> {
    let items = regex::Regex::new(r"(?s)<item>(.*?)</item\s*>").unwrap();
    let title_pattern = regex::Regex::new(r"(?is)<title>(.*?)</title\s*>").unwrap();
    let link_pattern = regex::Regex::new(r"(?is)<link>(.*?)</link\s*>").unwrap();
    let description_pattern = regex::Regex::new(r"(?is)<description>(.*?)</description\s*>").unwrap();
    items
        .captures_iter(xml)
        .take(limit)
        .filter_map(|caps| {
            let item = caps.get(1)?.as_str();
            let title = html_to_text(title_pattern.captures(item).and_then(|caps| caps.get(1)).map(|value| value.as_str()).unwrap_or_default());
            let url = decode_html(link_pattern.captures(item).and_then(|caps| caps.get(1)).map(|value| value.as_str()).unwrap_or_default()).trim().to_string();
            let snippet = html_to_text(description_pattern.captures(item).and_then(|caps| caps.get(1)).map(|value| value.as_str()).unwrap_or_default());
            if title.is_empty() || url.is_empty() {
                return None;
            }
            Some(WebSearchResult { title, url, snippet, source_rank: None })
        })
        .collect()
}

fn parse_wikipedia_search_results(json_text: &str, limit: usize, origin: &str) -> Vec<WebSearchResult> {
    let Ok(data) = serde_json::from_str::<Value>(json_text) else { return Vec::new() };
    data.get("query")
        .and_then(|value| value.get("search"))
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .take(limit)
                .filter_map(|item| {
                    let title = item.get("title").and_then(Value::as_str)?;
                    Some(WebSearchResult {
                        title: title.to_string(),
                        url: format!("{origin}/wiki/{}", percent_encode_spaces(title)),
                        snippet: html_to_text(item.get("snippet").and_then(Value::as_str).unwrap_or_default()),
                        source_rank: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn percent_encode_spaces(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join("_")
}

// ── 排行（对齐 searchQueryTerms / rankSearchResults）─────────────────────────

fn search_query_terms(query: &str) -> Vec<String> {
    let normalized = query.to_lowercase();
    let quoted_pattern = regex::Regex::new(r#"["“”']([^"“”']{2,})["“”']"#).unwrap();
    let mut terms: Vec<String> = quoted_pattern
        .captures_iter(&normalized)
        .map(|caps| caps.get(1).map(|value| value.as_str().trim()).unwrap_or_default().to_string())
        .collect();
    let words_pattern = regex::Regex::new(r#"[\s,，。、“”"'：:；;！？!?（）()【】\[\]<>|]+"#).unwrap();
    let stop_words: HashSet<&str> = [
        "搜索", "查询", "查找", "资料", "网页", "最新", "新闻", "内容", "信息", "结果",
        "site", "or", "and", "http", "https", "www", "com", "cn", "org", "net",
    ].into_iter().collect();
    let stripped = regex::Regex::new(r"(?i)\b(?:site|filetype):[^\s]+").unwrap().replace_all(&normalized, " ").to_string();
    for word in words_pattern.split(&stripped) {
        let term = word.trim();
        if term.chars().count() >= 2 && !stop_words.contains(term) {
            terms.push(term.to_string());
        }
    }
    let mut seen = HashSet::new();
    terms.retain(|term| seen.insert(term.clone()));
    terms.truncate(16);
    terms
}

fn rank_search_results(query: &str, results: Vec<WebSearchResult>, limit: usize, mode: &str) -> Vec<WebSearchResult> {
    let terms = search_query_terms(query);
    let query_lower = query.to_lowercase();
    let spam_pattern = regex::Regex::new(r"(?:免费下载|破解版|无限金币|点击进入|全网最全|合集下载)").unwrap();
    let mut scored: Vec<(f64, WebSearchResult)> = Vec::new();
    for (index, result) in results.into_iter().enumerate() {
        let normalized_url = canonical_web_url(&result.url);
        if !regex::Regex::new(r"(?i)^https?://").unwrap().is_match(&normalized_url) {
            continue;
        }
        let Some(hostname) = reqwest::Url::parse(&normalized_url).ok().and_then(|url| url.host_str().map(str::to_lowercase)) else { continue };
        if hostname.ends_with("bing.com") || hostname.ends_with("duckduckgo.com") || hostname.ends_with("google.com") {
            continue;
        }
        let title = result.title.to_lowercase();
        let snippet = result.snippet.to_lowercase();
        let matched = terms.iter().filter(|term| title.contains(term.as_str()) || snippet.contains(term.as_str())).count();
        let coverage = if terms.is_empty() { 1.0 } else { matched as f64 / terms.len() as f64 };
        let exact_title: i32 = terms.iter().map(|term| if title.contains(term.as_str()) { 8 } else { 0 }).sum();
        let snippet_score: i32 = terms.iter().map(|term| if snippet.contains(term.as_str()) { 3 } else { 0 }).sum();
        let exact_query_score = if title.contains(query_lower.trim()) { 18 } else { 0 };
        let rank_bonus = (6.0 - result.source_rank.unwrap_or(index) as f64 * 0.35).max(0.0);
        let spam_penalty = if spam_pattern.is_match(&format!("{title}\n{snippet}")) { 12 } else { 0 };
        let score = exact_title as f64 + snippet_score as f64 + exact_query_score as f64 + coverage * 24.0 + rank_bonus + source_mode_score(&normalized_url, mode) as f64 - spam_penalty as f64;
        // 低相关性过滤：原条件 coverage<0.25 且标题无整词命中 → 丢弃。
        // 放宽：百科类站点（source_kind=="百科"）豁免此过滤——Bing 拆词
        // 返回字典页时，维基/百度百科候选即使 coverage 低也保留（实体名
        // 在维基标题里常以消歧后缀出现，如「怀空（风云）」含「怀空」但
        // coverage 仍可能低，因为 terms 里有「风云」「天罪」等词）。
        let is_encyclopedia_site = web_source_kind(&normalized_url) == "百科";
        if terms.len() >= 3 && coverage < 0.25 && exact_title == 0 && !is_encyclopedia_site {
            continue;
        }
        scored.push((score, WebSearchResult { url: normalized_url, ..result }));
    }
    scored.sort_by(|left, right| right.0.partial_cmp(&left.0).unwrap_or(std::cmp::Ordering::Equal));
    let mut seen_urls = HashSet::new();
    let mut seen_titles = HashSet::new();
    let mut domain_counts: HashMap<String, usize> = HashMap::new();
    scored
        .into_iter()
        .filter(|(_, result)| {
            let title_key: String = result.title.to_lowercase().chars().filter(|c| !c.is_whitespace()).take(120).collect();
            if seen_urls.contains(&result.url) || (!title_key.is_empty() && seen_titles.contains(&title_key)) {
                return false;
            }
            let Some(hostname) = reqwest::Url::parse(&result.url).ok().and_then(|url| url.host_str().map(str::to_lowercase)) else { return false };
            if domain_counts.get(&hostname).copied().unwrap_or(0) >= 2 {
                return false;
            }
            seen_urls.insert(result.url.clone());
            if !title_key.is_empty() {
                seen_titles.insert(title_key);
            }
            *domain_counts.entry(hostname).or_insert(0) += 1;
            true
        })
        .take(limit)
        .map(|(_, result)| result)
        .collect()
}

// ── 站点黑名单（对齐 webBlocklist 一族）──────────────────────────────────────

const WEB_BLOCKLIST_FILENAME: &str = "web-blocklist.json";
const WEB_BLOCKLIST_TTL_MS: u128 = 30 * 24 * 60 * 60 * 1000;
const WEB_BLOCKLIST_MAX_ENTRIES: usize = 400;
const WEB_BLOCKLIST_FAIL_THRESHOLD: i64 = 3;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct WebBlocklistEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    hostname: String,
    reason: String,
    updated_at: u128,
    fail_count: i64,
}

fn web_blocklist_path() -> PathBuf {
    dirs::data_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join(WEB_BLOCKLIST_FILENAME)
}

struct BlocklistState {
    loaded: bool,
    entries: HashMap<String, WebBlocklistEntry>,
}

fn blocklist() -> &'static Mutex<BlocklistState> {
    static STATE: OnceLock<Mutex<BlocklistState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(BlocklistState { loaded: false, entries: HashMap::new() }))
}

fn load_web_blocklist(force: bool) {
    let mut state = blocklist().lock().unwrap();
    if state.loaded && !force {
        return;
    }
    state.entries.clear();
    if let Ok(raw) = std::fs::read_to_string(web_blocklist_path()) {
        if let Ok(parsed) = serde_json::from_str::<HashMap<String, WebBlocklistEntry>>(&raw) {
            for (key, mut value) in parsed {
                if value.hostname.is_empty() || value.updated_at == 0 {
                    continue;
                }
                if value.fail_count < 1 {
                    value.fail_count = WEB_BLOCKLIST_FAIL_THRESHOLD;
                }
                state.entries.insert(key, value);
            }
        }
    }
    state.loaded = true;
}

fn prune_web_blocklist(state: &mut BlocklistState, now: u128) {
    state.entries.retain(|_, entry| now.saturating_sub(entry.updated_at) < WEB_BLOCKLIST_TTL_MS);
    while state.entries.len() > WEB_BLOCKLIST_MAX_ENTRIES {
        let Some(oldest) = state.entries.iter().min_by_key(|(_, entry)| entry.updated_at).map(|(key, _)| key.clone()) else { break };
        state.entries.remove(&oldest);
    }
}

fn persist_web_blocklist() {
    let state = blocklist().lock().unwrap();
    if state.entries.is_empty() {
        return;
    }
    if let Ok(raw) = serde_json::to_string_pretty(&state.entries) {
        let _ = std::fs::write(web_blocklist_path(), raw);
    }
}

fn is_web_infra_error_message(message: &str) -> bool {
    regex::Regex::new(r"(?i)(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS 解析失败|ECONNREFUSED|ERR_CONNECTION_ABORTED|代理连接失败)").unwrap().is_match(message)
}

fn is_web_url_blocked(canonical: &str) -> bool {
    let state = blocklist().lock().unwrap();
    if let Some(entry) = state.entries.get(canonical) {
        if entry.fail_count >= WEB_BLOCKLIST_FAIL_THRESHOLD {
            return true;
        }
    }
    let hostname = web_hostname_of(canonical).unwrap_or_default();
    state.entries.get(&hostname).map(|entry| entry.fail_count >= WEB_BLOCKLIST_FAIL_THRESHOLD).unwrap_or(false)
}

fn assert_url_not_blocked(url_value: &str) -> Result<(), String> {
    load_web_blocklist(false);
    let canonical = canonical_web_url(url_value);
    if !is_web_url_blocked(&canonical) {
        return Ok(());
    }
    let state = blocklist().lock().unwrap();
    let entry = state.entries.get(&canonical).or_else(|| web_hostname_of(&canonical).and_then(|host| state.entries.get(&host)));
    Err(format!(
        "该地址已被标记为不可访问（连续 {} 次失败：{}），已跳过本次无效请求。请改用其他来源或公开镜像。",
        entry.map(|value| value.fail_count).unwrap_or(WEB_BLOCKLIST_FAIL_THRESHOLD),
        entry.map(|value| value.reason.as_str()).filter(|value| !value.is_empty()).unwrap_or("未知原因")
    ))
}

fn record_web_success(url_value: &str) {
    let canonical = canonical_web_url(url_value);
    let hostname = web_hostname_of(url_value);
    let mut state = blocklist().lock().unwrap();
    let mut dirty = state.entries.remove(&canonical).is_some();
    if let Some(hostname) = &hostname {
        dirty |= state.entries.remove(hostname).is_some();
    }
    drop(state);
    if dirty {
        persist_web_blocklist();
    }
}

fn record_web_failure(raw_url: &str, message: &str) {
    if reqwest::Url::parse(raw_url).is_err() {
        return;
    }
    let canonical = canonical_web_url(raw_url);
    if !regex::Regex::new(r"(?i)^https?://").unwrap().is_match(&canonical) {
        return;
    }
    let Some(hostname) = web_hostname_of(&canonical) else { return };
    // 黑名单只记录「站点属性」导致的失败：登录墙、反爬拦截、无权限。
    if is_web_infra_error_message(message) {
        return;
    }
    if regex::Regex::new(r"(?i)(?:timeout|timed out|请求超时)").unwrap().is_match(message) {
        return;
    }
    if regex::Regex::new(r"\b(?:408|500|502|503|504)\b").unwrap().is_match(message) {
        return;
    }
    let reason = if regex::Regex::new(BLOCKED_PAGE_PATTERN).unwrap().is_match(message) {
        "登录墙/反爬拦截".to_string()
    } else if regex::Regex::new(r"401|403").unwrap().is_match(message) {
        format!("无权限（{}）", message.chars().take(60).collect::<String>())
    } else {
        return;
    };
    let now = crate::state::now_ms();
    let mut state = blocklist().lock().unwrap();
    prune_web_blocklist(&mut state, now);
    let fail_count = match state.entries.get(&canonical) {
        Some(previous) if now.saturating_sub(previous.updated_at) < WEB_BLOCKLIST_TTL_MS => previous.fail_count + 1,
        _ => 1,
    };
    state.entries.insert(canonical.clone(), WebBlocklistEntry {
        url: Some(canonical),
        hostname,
        reason,
        updated_at: now,
        fail_count,
    });
    if state.entries.len() > WEB_BLOCKLIST_MAX_ENTRIES {
        prune_web_blocklist(&mut state, now);
    }
    drop(state);
    persist_web_blocklist();
}

fn filter_blocked_search_results(results: Vec<WebSearchResult>) -> (Vec<WebSearchResult>, Vec<String>) {
    let mut kept = Vec::new();
    let mut excluded_hosts = HashSet::new();
    for item in results {
        if item.url.is_empty() || !is_web_url_blocked(&canonical_web_url(&item.url)) {
            kept.push(item);
            continue;
        }
        if let Some(hostname) = web_hostname_of(&item.url) {
            let state = blocklist().lock().unwrap();
            if !state.entries.contains_key(&hostname) {
                excluded_hosts.insert(hostname);
            }
        }
    }
    (kept, excluded_hosts.into_iter().collect())
}

// 网页缓存目录：star-companion-web-cache/，与论文缓存同父目录但独立子目录。
pub use crate::paper_cache::web_cache_directory;

fn web_cache_id_for_url(url: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(url.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>()[..24].to_string()
}

/// 网页正文落盘：全文写入缓存文件，返回摘要（前 2000 字 + 缓存编号 + 总字符数）。
/// 模型看到摘要后用 grep 检索缓存目录定位后半段，不需要重复 fetch。
fn cache_webpage_text(url: &str, title: &str, source_kind: &str, final_url: &str, body: &str) -> String {
    let root = web_cache_directory();
    cleanup_web_cache();
    let _ = std::fs::create_dir_all(&root);
    let cache_id = web_cache_id_for_url(url);
    let text_file = format!("{cache_id}.txt");
    let total_chars = body.chars().count();
    let text_path = root.join(&text_file);
    // 写全文（不做 30K 截断——缓存文件是完整的，模型用 grep 检索）
    let _ = std::fs::write(&text_path, body.as_bytes());
    let expires_at = crate::state::now_ms() + 60 * 60 * 1000; // 60 分钟 TTL
    let record = json!({
        "cacheId": cache_id,
        "title": title,
        "sourceUrl": final_url,
        "createdAt": crate::state::now_ms(),
        "expiresAt": expires_at,
        "characters": total_chars,
        "textFile": text_file,
    });
    let _ = std::fs::write(root.join(format!("{cache_id}.json")), serde_json::to_string_pretty(&record).unwrap_or_default());
    // 前 2000 字预览进模型上下文
    let preview: String = body.chars().take(2000).collect();
    format!(
        "标题：{title}\n地址：{final_url}\n来源类型：{source_kind}\n总字符数：{total_chars}\n本地缓存编号：{cache_id}\n缓存有效期：60 分钟\n\n正文前 2000 字：\n{preview}\n\n[正文已截断——全文 {total_chars} 字已落盘。后半段请用 grep 检索缓存目录 {dir} 或关键词检索，grep 会自动返回网页缓存中的行号和上下文。不要对同一 URL 重复 fetch。]\n",
        dir = root.to_string_lossy(),
    )
}

/// 清理过期的网页缓存（与论文缓存同机制，60 分钟 TTL）。
fn cleanup_web_cache() {
    let root = web_cache_directory();
    let Ok(entries) = std::fs::read_dir(&root) else { return };
    let now = crate::state::now_ms();
    for entry in entries.filter_map(|entry| entry.ok()) {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.ends_with(".json") { continue; }
        let cache_id = &name[..name.len() - 5];
        let expired = match std::fs::read_to_string(entry.path()) {
            Ok(raw) => match serde_json::from_str::<Value>(&raw) {
                Ok(record) => record.get("expiresAt").and_then(Value::as_u64).map(|e| (e as u128) <= now).unwrap_or(true),
                Err(_) => true,
            },
            Err(_) => true,
        };
        if expired {
            let _ = std::fs::remove_file(entry.path());
            let _ = std::fs::remove_file(root.join(format!("{cache_id}.txt")));
        }
    }
}

// ── 内存缓存（对齐 cachedWebValue / storeWebValue）───────────────────────────

struct CacheEntry {
    expires_at: u128,
    value: String,
}

fn cache_slot(name: &'static str) -> &'static Mutex<VecDeque<(String, CacheEntry)>> {
    static SEARCH: OnceLock<Mutex<VecDeque<(String, CacheEntry)>>> = OnceLock::new();
    static PAGE: OnceLock<Mutex<VecDeque<(String, CacheEntry)>>> = OnceLock::new();
    if name == "search" { SEARCH.get_or_init(Default::default) } else { PAGE.get_or_init(Default::default) }
}

fn cached_web_value(name: &'static str, key: &str) -> Option<String> {
    let mut cache = cache_slot(name).lock().unwrap();
    if let Some(position) = cache.iter().position(|(cached_key, _)| cached_key == key) {
        let entry = cache.remove(position).unwrap().1;
        if entry.expires_at > crate::state::now_ms() {
            return Some(entry.value);
        }
    }
    None
}

fn store_web_value(name: &'static str, key: &str, value: &str, ttl_ms: u128, max_entries: usize) {
    let mut cache = cache_slot(name).lock().unwrap();
    cache.push_back((key.to_string(), CacheEntry { expires_at: crate::state::now_ms() + ttl_ms, value: value.to_string() }));
    while cache.len() > max_entries {
        cache.pop_front();
    }
}

// ── 错误消息与诊断（对齐 errorMessage / shortWebUrl / format*）───────────────

fn error_message(error: &str) -> String {
    if regex::Regex::new(r"(?i)aborted|abort").unwrap().is_match(error) {
        return "请求已取消".into();
    }
    if regex::Regex::new(r"(?i)timeout|timed out|signal timed out").unwrap().is_match(error) {
        return "请求超时，可能是网络、代理或目标站响应过慢".into();
    }
    if regex::Regex::new(r"(?i)certificate|tls|ssl").unwrap().is_match(error) {
        return format!("TLS/证书握手失败：{error}");
    }
    if regex::Regex::new(r"(?i)ENOTFOUND|EAI_AGAIN|DNS|getaddrinfo").unwrap().is_match(error) {
        return format!("DNS 解析失败：{error}");
    }
    if regex::Regex::new(r"(?i)ECONNREFUSED|ECONNRESET|socket|network|fetch failed").unwrap().is_match(error) {
        return format!("网络请求失败，可能是代理、防火墙、DNS 或搜索站拦截：{error}");
    }
    error.to_string()
}

#[allow(dead_code)]
fn short_web_url(value: &str) -> String {
    let Ok(url) = reqwest::Url::parse(value) else {
        return value.chars().take(140).collect();
    };
    let query = url.query_pairs()
        .find(|(key, _)| key == "q" || key == "srsearch")
        .map(|(_, value)| value.to_string())
        .unwrap_or_default();
    format!(
        "{}{}{}",
        url.host_str().unwrap_or_default(),
        url.path(),
        if query.is_empty() { String::new() } else { format!("?q={}", query.chars().take(80).collect::<String>()) }
    )
}

fn describe_proxy_route(route: &str) -> String {
    let normalized = route.trim();
    if normalized.is_empty() || normalized == "DIRECT" {
        return "系统直连".into();
    }
    normalized.split(';').map(str::trim).filter(|item| !item.is_empty()).collect::<Vec<_>>().join(" → ")
}

#[allow(dead_code)]
fn last_resolved_web_proxy() -> String {
    resolved_proxy()
}

#[allow(dead_code)]
fn format_web_search_diagnostics(
    query: &str,
    allowed_hosts: &[String],
    probes: &[WebSearchProbe],
    collected_count: usize,
    eligible_count: usize,
) -> String {
    let failed = probes.iter().filter(|probe| !probe.ok).count();
    let succeeded = probes.len() - failed;
    let reason = if collected_count == 0 {
        "所有搜索入口均未返回候选结果"
    } else if !allowed_hosts.is_empty() && eligible_count == 0 {
        "用户指定站点未命中可用候选"
    } else {
        "候选结果排序后为空"
    };
    let mut lines: Vec<String> = vec![
        format!("网页搜索失败：{reason}"),
        format!("关键词：{query}"),
    ];
    if !allowed_hosts.is_empty() {
        lines.push(format!("限定来源：{}", allowed_hosts.join("、")));
    }
    lines.push(format!("网络通道：{}", last_resolved_web_proxy()));
    lines.push(format!(
        "入口统计：成功 {succeeded}/{}，失败 {failed}/{}，候选 {collected_count}，可用候选 {eligible_count}",
        probes.len(),
        probes.len()
    ));
    lines.push("入口明细：".into());
    for (index, probe) in probes.iter().enumerate() {
        lines.push(if probe.ok {
            format!("{}. ✅ {} · {} · {}ms · 结果 {} · {}", index + 1, probe.label, probe.status, probe.duration_ms, probe.count, short_web_url(&probe.url))
        } else {
            format!("{}. ❌ {} · {}ms · {} · {}", index + 1, probe.label, probe.duration_ms, probe.error, short_web_url(&probe.url))
        });
    }
    lines.push("建议：检查本机网络、代理、防火墙、DNS；或改用更精准关键词、直接提供目标网址。".into());
    lines.join("\n")
}

fn format_web_search_empty_result(query: &str, mode: &str, probes: &[WebSearchProbe], eligible_results: &[WebSearchResult]) -> String {
    let succeeded = probes.iter().filter(|probe| probe.ok).count();
    let failed = probes.len() - succeeded;
    let mut lines: Vec<String> = vec![
        format!(r#"<web_search_empty query="{}" mode="{mode}">"#, query.replace('"', "&quot;")),
        "搜索入口已经正常返回候选，但本地相关性排序未发现可作为证据的页面。此结果不属于网络故障或工具执行失败。".into(),
        format!("入口状态：成功 {succeeded}/{}，失败 {failed}/{}，候选 {}。", probes.len(), probes.len(), eligible_results.len()),
        "可能原因：查询同时混入互不相属的人物、作品或限定词；请拆成单一实体与单一事实重新搜索，禁止原样重复查询。".into(),
    ];
    if !eligible_results.is_empty() {
        let preview: Vec<String> = eligible_results
            .iter()
            .take(5)
            .enumerate()
            .map(|(index, item)| format!("{}. {}\n   {}", index + 1, item.title, item.url))
            .collect();
        lines.push(format!("被过滤候选预览：\n{}", preview.join("\n")));
    }
    // 被过滤候选里可能混着字典页（Bing 拆词），但维基/百科候选即使被
    // coverage 过滤也会因为豁免规则保留——这里再单独提示模型：若被过滤
    // 预览里有百科类 URL，直接 fetch 它，不要换词重搜。
    let has_encyclopedia_preview = eligible_results.iter().any(|item| web_source_kind(&item.url) == "百科");
    if has_encyclopedia_preview {
        lines.push("被过滤候选中含百科类页面：若其中某条标题与查询实体相关，直接 fetch_webpage 该 URL 取正文，不要再用不同关键词重搜（搜索引擎会拆词命中单字字典页，换词也救不回来）。".into());
    }
    lines.push("</web_search_empty>".into());
    lines.join("\n")
}

// ── 抓取通道（对齐 fetchPublicPage）──────────────────────────────────────────

fn web_client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent(WEB_USER_AGENT)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .expect("reqwest client")
}

fn set_resolved_proxy(route: &str) {
    static ROUTE: OnceLock<std::sync::RwLock<String>> = OnceLock::new();
    let slot = ROUTE.get_or_init(|| std::sync::RwLock::new(String::from("尚未解析系统代理")));
    *slot.write().unwrap() = describe_proxy_route(route);
}

pub fn resolved_proxy() -> String {
    static ROUTE: OnceLock<std::sync::RwLock<String>> = OnceLock::new();
    ROUTE.get_or_init(|| std::sync::RwLock::new(String::from("尚未解析系统代理"))).read().unwrap().clone()
}

/// 手动跟随重定向（≤6 跳），每跳都过公网校验；记录实际代理路径供诊断。
async fn fetch_public_page(value: &str) -> Result<reqwest::Response, String> {
    let mut current = assert_public_web_url(value)?;
    let client = web_client();
    for _redirect in 0..6 {
        set_resolved_proxy("DIRECT");
        let response = client
            .get(current.clone())
            .header(reqwest::header::ACCEPT, "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.7")
            .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9,en;q=0.6")
            .send()
            .await
            .map_err(|error| format!("{}；网络通道：{}", error_message(&error.to_string()), resolved_proxy()))?;
        let status = response.status().as_u16();
        if ![301, 302, 303, 307, 308].contains(&status) {
            return Ok(response);
        }
        let Some(location) = response.headers().get(reqwest::header::LOCATION).and_then(|value| value.to_str().ok()) else {
            return Ok(response);
        };
        let next = current.join(location).map_err(|error| error.to_string())?;
        current = assert_public_web_url(next.as_str())?;
    }
    Err("网页重定向次数过多".into())
}

// ── 搜索入口（对齐 searchPublicWeb）──────────────────────────────────────────

fn normalize_search_mode(value: Option<&str>, query: &str, allowed_hosts: &[String]) -> &'static str {
    if !allowed_hosts.is_empty() {
        return "site";
    }
    let requested = value.unwrap_or("auto").trim().to_lowercase();
    if requested == "site" {
        return "general";
    }
    if ["general", "site", "encyclopedia", "community", "news"].contains(&requested.as_str()) {
        return match requested.as_str() {
            "general" => "general",
            "site" => "site",
            "encyclopedia" => "encyclopedia",
            "community" => "community",
            _ => "news",
        };
    }
    if regex::Regex::new(r"(?i)(?:百科|词条|wikipedia|wiki)").unwrap().is_match(query) {
        return "encyclopedia";
    }
    if regex::Regex::new(r"(?i)(?:reddit|知乎|论坛|社区|讨论帖|用户评价)").unwrap().is_match(query) {
        return "community";
    }
    if regex::Regex::new(r"(?i)(?:最新|新闻|今日|今天|刚刚|近期|本周|本月|动态|进展)").unwrap().is_match(query) {
        return "news";
    }
    "general"
}

fn build_search_endpoints(query: &str, mode: &str, allowed_hosts: &[String], fallback: bool) -> Vec<WebSearchEndpoint> {
    let site_scope = allowed_hosts.iter().map(|host| format!("site:{host}")).collect::<Vec<_>>().join(" OR ");
    let scoped_query = if !site_scope.is_empty() {
        format!("{query} ({site_scope})")
    } else if mode == "community" {
        format!("{query} (site:reddit.com OR site:zhihu.com)")
    } else if mode == "news" {
        format!("{query} 新闻")
    } else {
        query.to_string()
    };
    let encode = |value: &str| {
        let mut encoded = String::new();
        for byte in value.as_bytes() {
            match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => encoded.push(*byte as char),
                other => encoded.push_str(&format!("%{other:02X}")),
            }
        }
        encoded
    };
    if fallback {
        return vec![WebSearchEndpoint {
            label: if mode == "site" { "Bing HTML 限定来源兜底" } else { "Bing HTML 搜索兜底" },
            url: format!("https://www.bing.com/search?q={}&setlang=zh-hans", encode(&scoped_query)),
            kind: EndpointKind::BingHtml,
        }];
    }
    // 全模式并发：不再按 mode 二选一，所有入口同时跑，rank 阶段统一排序。
    // Bing/DDG 拆词返回字典页时，维基 API + 百科 site: 查询能补回正确实体。
    // site 模式仍保留限定域名的 scoped_query。
    let wiki_query = query.to_string();
    let encyclopedia_query = format!("{query} (site:baike.baidu.com OR site:wikipedia.org)");
    let mut endpoints: Vec<WebSearchEndpoint> = Vec::new();
    // 维基 API（中英）—— 不拆词，srsearch 整串传给引擎，召回最稳。
    endpoints.push(WebSearchEndpoint { label: "中文维基 API", url: format!("https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch={}&format=json&origin=*", encode(&wiki_query)), kind: EndpointKind::Wikipedia("https://zh.wikipedia.org") });
    endpoints.push(WebSearchEndpoint { label: "英文维基 API", url: format!("https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch={}&format=json&origin=*", encode(&wiki_query)), kind: EndpointKind::Wikipedia("https://en.wikipedia.org") });
    // Bing RSS 百科 site: 查询 —— 把百科类站点拉进候选池。
    endpoints.push(WebSearchEndpoint { label: "Bing RSS 百科搜索", url: format!("https://www.bing.com/search?format=rss&q={}", encode(&encyclopedia_query)), kind: EndpointKind::BingRss });
    // 常规入口（Bing RSS + DDG）—— site 模式带限定域名。
    let primary_label = if mode == "site" { "Bing RSS 限定来源" } else { "Bing RSS 常规搜索" };
    endpoints.push(WebSearchEndpoint { label: primary_label, url: format!("https://www.bing.com/search?format=rss&q={}", encode(&scoped_query)), kind: EndpointKind::BingRss });
    let ddg_label = if mode == "site" { "DuckDuckGo HTML 限定来源" } else { "DuckDuckGo HTML 常规搜索" };
    endpoints.push(WebSearchEndpoint { label: ddg_label, url: format!("https://html.duckduckgo.com/html/?q={}&kl=cn-zh", encode(&scoped_query)), kind: EndpointKind::DuckHtml });
    // community/news 模式额外补一个对应入口（不挤掉通用入口）。
    if mode == "community" {
        let community_query = format!("{query} (site:reddit.com OR site:zhihu.com)");
        endpoints.push(WebSearchEndpoint { label: "DuckDuckGo HTML 社区搜索", url: format!("https://html.duckduckgo.com/html/?q={}&kl=cn-zh", encode(&community_query)), kind: EndpointKind::DuckHtml });
    }
    if mode == "news" {
        endpoints.push(WebSearchEndpoint { label: "Bing News RSS", url: format!("https://www.bing.com/news/search?format=rss&q={}", encode(query)), kind: EndpointKind::BingRss });
    }
    endpoints
}

async fn run_search_endpoint(endpoint: &WebSearchEndpoint, limit: usize) -> WebSearchProbe {
    let started = std::time::Instant::now();
    let outcome = async {
        let response = fetch_public_page(&endpoint.url).await?;
        let status = response.status().as_u16();
        if !response.status().is_success() {
            let body = read_response_text(response, 4096).await.unwrap_or_default();
            let blocked = regex::Regex::new(BLOCKED_PAGE_PATTERN).unwrap().is_match(&body);
            return Err(if blocked {
                format!("搜索服务返回 {status}，疑似验证码、登录墙或反爬页面")
            } else {
                format!("搜索服务返回 {status}")
            });
        }
        let text = read_response_text(response, 2 * 1024 * 1024).await?;
        let results = match endpoint.kind {
            EndpointKind::BingHtml => parse_bing_results(&text, limit),
            EndpointKind::BingRss => parse_bing_rss_results(&text, limit),
            EndpointKind::DuckHtml => parse_duck_results(&text, limit),
            EndpointKind::Wikipedia(origin) => parse_wikipedia_search_results(&text, limit, origin),
        };
        Ok::<Vec<WebSearchResult>, String>(results)
    }
    .await;
    match outcome {
        Ok(results) => WebSearchProbe {
            ok: true,
            label: endpoint.label,
            url: endpoint.url.clone(),
            status: 200,
            duration_ms: started.elapsed().as_millis(),
            count: results.len(),
            results,
            error: String::new(),
        },
        Err(error) => WebSearchProbe {
            ok: false,
            label: endpoint.label,
            url: endpoint.url.clone(),
            status: 0,
            duration_ms: started.elapsed().as_millis(),
            count: 0,
            results: Vec::new(),
            error: error_message(&error),
        },
    }
}

/// 搜索公开网页（对齐 searchPublicWeb）：多入口并发 → 黑名单过滤 → 相关性排行。
pub async fn search_public_web(
    query_value: &str,
    max_results: u64,
    allowed_hosts_value: &[String],
    mode_value: Option<&str>,
) -> Result<String, String> {
    let query = query_value.trim();
    if query.is_empty() {
        return Err("搜索关键词不能为空".into());
    }
    let allowed_hosts = normalize_web_hosts(allowed_hosts_value);
    let mode = normalize_search_mode(mode_value, query, &allowed_hosts);
    let limit = (max_results.max(1).min(8)).max(3) as usize;
    let cache_key = format!("{}|{}|{mode}|{limit}", query.to_lowercase(), allowed_hosts.join(","));
    if let Some(cached) = cached_web_value("search", &cache_key) {
        return Ok(cached);
    }
    load_web_blocklist(false);
    let endpoints = build_search_endpoints(query, mode, &allowed_hosts, false);
    let mut searched: Vec<WebSearchProbe> = futures_util::future::join_all(
        endpoints.iter().map(|endpoint| run_search_endpoint(endpoint, limit)),
    )
    .await;
    let (blocklist_filter, excluded_hosts) = {
        let collected: Vec<WebSearchResult> = searched.iter().filter(|probe| probe.ok).flat_map(|probe| probe.results.clone()).collect();
        filter_blocked_search_results(collected)
    };
    let mut collected = blocklist_filter;
    if collected.len() < limit.min(3) && mode != "encyclopedia" {
        let fallback_endpoints = build_search_endpoints(query, mode, &allowed_hosts, true);
        let fallback: Vec<WebSearchProbe> = futures_util::future::join_all(
            fallback_endpoints.iter().map(|endpoint| run_search_endpoint(endpoint, limit)),
        )
        .await;
        searched.extend(fallback);
        collected = searched.iter().filter(|probe| probe.ok).flat_map(|probe| probe.results.clone()).collect();
    }
    let eligible_results: Vec<WebSearchResult> = collected
        .into_iter()
        .enumerate()
        .map(|(index, mut item)| {
            item.source_rank = Some(index);
            item
        })
        .filter(|item| allowed_hosts.is_empty() || web_host_allowed(&item.url, &allowed_hosts))
        .collect();
    let results = rank_search_results(query, eligible_results.clone(), limit, mode);
    if results.is_empty() {
        let empty_result = format_web_search_empty_result(query, mode, &searched, &eligible_results);
        store_web_value("search", &cache_key, &empty_result, 2 * 60 * 1000, 160);
        return Ok(empty_result);
    }
    let fetched_at = iso_timestamp(crate::state::now_ms());
    let mut lines: Vec<String> = vec![
        format!(r#"<web_search_results query="{}" mode="{mode}" fetched_at="{fetched_at}">"#, query.replace('"', "&quot;")),
        if allowed_hosts.is_empty() {
            format!("搜索已在 {fetched_at} 通过实时 HTTP 完成，返回 {} 个排序后的候选。以下仅为候选清单，不是页面正文。", results.len())
        } else {
            format!("搜索已在 {fetched_at} 通过实时 HTTP 完成，严格限定来源：{}。以下仅为候选清单，不是页面正文。", allowed_hosts.join("、"))
        },
    ];
    if !excluded_hosts.is_empty() {
        lines.push(format!("已提前排除历史不可访问站点：{}。", excluded_hosts.join("、")));
    }
    for (index, item) in results.iter().enumerate() {
        let mut entry = format!(
            "{}. {}\n   地址：{}\n   来源类型：{}",
            index + 1,
            if item.title.is_empty() { "未提供标题" } else { &item.title },
            item.url,
            web_source_kind(&item.url)
        );
        if !item.snippet.is_empty() {
            entry.push_str(&format!("\n   摘要：{}", item.snippet.chars().take(220).collect::<String>()));
        }
        lines.push(entry);
    }
    lines.push("下一步：先根据标题与摘要判断相关性，再对真正需要核验的 1～3 条调用 fetch_webpage(url)，url 必须原样取自上方地址字段；摘要已能回答的问题无需抓页，无关候选直接忽略。".into());
    let output = format!("{}\n</web_search_results>", lines.join("\n\n"));
    store_web_value("search", &cache_key, &output, 10 * 60 * 1000, 120);
    Ok(output)
}

// ── 抓取入口（对齐 fetchPublicWebpage / fetchWebpageEvidence）────────────────

async fn parse_public_webpage_response(
    response: reqwest::Response,
    requested_url: &str,
    max_chars_value: u64,
) -> Result<String, String> {
        let max_chars = (max_chars_value.max(2000).min(30000)) as usize;
        let content_type = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        let final_url = response.url().as_str().to_string();
        let disposition = response
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_lowercase();
        // PDF 分支：解析进论文缓存，正文不直接进上下文。
        if paper_cache::is_pdf_web_response(&content_type, &disposition, &final_url, requested_url) {
            let data = response.bytes().await.map_err(|error| error.to_string())?.to_vec();
            let record = paper_cache::cache_pdf_response(&data, &final_url, requested_url, "")?;
            return Ok(paper_cache::format_paper_cache_summary(&record));
        }
        if !content_type.is_empty()
            && !content_type.contains("text/")
            && !content_type.contains("html")
            && !content_type.contains("json")
            && !content_type.contains("xml")
        {
            return Err(format!("暂不支持此网页内容类型：{content_type}"));
        }
        let source = read_response_text(response, 2 * 1024 * 1024).await?;
        let title_pattern = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title\s*>").unwrap();
        let html_title = title_pattern.captures(&source).and_then(|caps| caps.get(1)).map(|value| html_to_text(value.as_str())).unwrap_or_default();
        let plain_title = regex::Regex::new(r"(?im)^Title:\s*(.+)$").unwrap().captures(&source).and_then(|caps| caps.get(1)).map(|value| value.as_str().trim().to_string()).unwrap_or_default();
        let title = if html_title.trim().is_empty() { plain_title } else { html_title };
        let is_html = content_type.contains("html")
            || regex::Regex::new(r"(?i)<(?:!doctype\s+html|html|head|body)\b").unwrap().is_match(&source);
        let plain_content = regex::Regex::new(r"(?i)Markdown Content:\s*([\s\S]*)").unwrap().captures(&source).and_then(|caps| caps.get(1)).map(|value| value.as_str().trim().to_string()).unwrap_or_else(|| source.trim().to_string());
        let content = if is_html { html_document_to_text(&source) } else { plain_content };
        let blocked_page = regex::Regex::new(BLOCKED_PAGE_PATTERN).unwrap();
        if blocked_page.is_match(&format!("{}\n{}", title, content.chars().take(1600).collect::<String>())) {
            return Err("网页返回验证码、登录墙或反爬页面，已拒绝作为有效来源".into());
        }
        // 首页/导航页即使能解析也没有证据价值。
        let requested_path = reqwest::Url::parse(requested_url).map(|url| url.path().trim_end_matches('/').to_string()).unwrap_or_default();
        if requested_path.chars().count() <= 1 && content.chars().count() < 800 {
            return Err("该地址是站点首页或入口页，正文只有导航内容，不含可核验信息。请改用 search_web 搜索带具体主题词的页面（如“site:域名 主题词”）。".into());
        }
        let readable = if content.is_empty() { title.clone() } else { content };
        if readable.chars().count() < 60 {
            return Err("网页正文过短或依赖脚本渲染，解析失败".into());
        }
        // 正文落盘：全文写缓存文件，返回摘要（前 2000 字 + 缓存编号 + 总字符数）。
        let source_kind = web_source_kind(&final_url);
        let title_text = if title.trim().is_empty() { "未提供标题".to_string() } else { title.trim().to_string() };
        Ok(cache_webpage_text(&final_url, &title_text, &source_kind, &final_url, &readable))
}

/// 抓取公开网页（对齐 fetchPublicWebpage）：缓存 → 直抓（PDF 走论文缓存）→ 失败回退本地无头渲染 → 记黑名单。
pub async fn fetch_public_webpage(url_value: &str, max_chars_value: u64) -> Result<String, String> {
    let url = assert_public_web_url(url_value.trim())?.to_string();
    assert_url_not_blocked(&url)?;
    let cache_key = format!("{url}\n{}", max_chars_value.max(2000).min(30000));
    if let Some(cached) = cached_web_value("page", &cache_key) {
        return Ok(cached);
    }
    // PDF 判定前置（对齐 Electron directWasPdf）：URL 路径 / Content-Type /
    // Content-Disposition 任一命中即 PDF。PDF 必须走直抓（渲染回退拿不到文本层），
    // 所以在进渲染回退之前就分流。
    let looks_like_pdf = {
        let pathname = reqwest::Url::parse(&url)
            .map(|u| u.path().to_lowercase())
            .unwrap_or_else(|_| url.to_lowercase());
        pathname.ends_with(".pdf")
    };
    // 默认路径：隐藏 WebView 真实渲染（对齐用户直觉——百科/维基/新闻普遍
    // JS 渲染或风控壳页，直抓经常只拿到 4.4KB 挑战壳）。渲染失败再降级直抓。
    if !looks_like_pdf {
        if let Ok(content) = render_public_webpage_locally(&url, max_chars_value).await {
            store_web_value("page", &cache_key, &content, 30 * 60 * 1000, 240);
            record_web_success(&url);
            return Ok(content);
        }
        // 渲染失败（无 AppHandle/窗口创建失败/正文过短）→ 落直抓兜底。
    }
    match fetch_public_page(&url).await {
        Ok(response) => {
            let content_type = response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or("").to_lowercase();
            let disposition = response.headers().get(reqwest::header::CONTENT_DISPOSITION).and_then(|value| value.to_str().ok()).unwrap_or("").to_lowercase();
            let final_url = response.url().as_str().to_string();
            let direct_was_pdf = paper_cache::is_pdf_web_response(&content_type, &disposition, &final_url, &url);
            match parse_public_webpage_response(response, &url, max_chars_value).await {
                Ok(content) => {
                    store_web_value("page", &cache_key, &content, 30 * 60 * 1000, 240);
                    record_web_success(&url);
                    Ok(content)
                }
                Err(error) => {
                    record_web_failure(&url, &error);
                    // PDF 失败不回退渲染（渲染也拿不到文本层）。
                    if direct_was_pdf {
                        Err(error)
                    } else {
                        // 渲染已在函数开头试过（默认路径），这里只可能是
                        // 「渲染失败→直抓也失败」的二次失败：合并报错，
                        // 不再重复渲染（避免白等 20s）。
                        Err(format!("{error}；本地渲染解析失败（开头已试过）"))
                    }
                }
            }
        }
        Err(error) => {
            record_web_failure(&url, &error);
            // 直抓本身失败（DNS/超时/反爬首层）。渲染在函数开头已试过
            // （默认路径），这里不重复渲染，直接合并报错。
            let merged = format!("{error}；本地渲染解析失败（开头已试过）");
            record_web_failure(&url, &merged);
            Err(merged)
        }
    }
}

// ── 无头渲染回退（对齐 renderPublicWebpageLocally）────────────────────────────

/// lib.rs setup 时注入的应用句柄（隐藏渲染窗口需要）。
fn web_app_handle_slot() -> &'static OnceLock<tauri::AppHandle> {
    static HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
    &HANDLE
}

/// 由 lib.rs setup 调用一次。
pub fn set_app_handle(handle: &tauri::AppHandle) {
    let _ = web_app_handle_slot().set(handle.clone());
}

/// 隐藏 WebView 真实渲染公开网页并解析正文（对齐 Electron 的 BrowserWindow 回退：
/// loadURL → 20s 超时 → 450ms 稳定等待 → outerHTML → 文本化 → 销毁）。
/// 需要 WebView2 runtime（Tauri 本身依赖它，主窗口同款）。
async fn render_public_webpage_locally(url: &str, max_chars_value: u64) -> Result<String, String> {
    use tauri::Manager;
    let handle = web_app_handle_slot()
        .get()
        .ok_or_else(|| "无应用句柄（web_tools::set_app_handle 未注入）".to_string())?
        .clone();
    let parsed = reqwest::Url::parse(url).map_err(|error| format!("渲染地址无效：{error}"))?;
    let label = format!("lyra-render-{}", crate::state::now_ms());
    let builder = tauri::WebviewWindowBuilder::new(&handle, &label, tauri::WebviewUrl::External(parsed))
        .title("lyra-render")
        .visible(false)
        .inner_size(1024.0, 768.0)
        .resizable(false)
        .decorations(false)
        .skip_taskbar(true);
    let window = builder
        .build()
        .map_err(|error| format!("渲染窗口创建失败：{error}"))?;
    let result = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        // 等 WebView2 完成首帧加载。固定等待之外再轮询正文出现——
        // 百度/搜狗这类风控壳页要先执行挑战 JS（heicha acs-token）再异步注入正文，
        // 纯等 2.5s 可能撞上壳页；轮询 readyState + 正文长度，最长 15s。
        let mut html = String::new();
        let mut challenge_done = false;
        for _ in 0..30 {
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            let (tx, rx) = tokio::sync::oneshot::channel::<String>();
            let tx_slot = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
            let tx_slot_ref = tx_slot.clone();
            window
                .eval_with_callback(
                    "(function(){ try { var h = document.documentElement ? document.documentElement.outerHTML : \"\"; window.__lyraCb(JSON.stringify({ ready: document.readyState, title: document.title || \"\", len: h.length, html: h })); } catch (e) { window.__lyraCb(String(e)); } })()",
                    move |value| {
                        if let Some(sender) = tx_slot_ref.lock().unwrap().take() {
                            let _ = sender.send(value);
                        }
                    },
                )
                .map_err(|error| format!("渲染取 HTML 失败：{error}"))?;
            let raw = tokio::time::timeout(std::time::Duration::from_secs(3), rx)
                .await
                .map_err(|_| "渲染取 HTML 回调超时".to_string())?
                .map_err(|_| "渲染取 HTML 回调丢失".to_string())?;
            // 回传是 JSON 序列化的字符串（带引号转义）。
            let decoded: String = serde_json::from_str(&raw).unwrap_or(raw);
            // 解析 {ready,title,len,html} 结构；失败说明页面异常，取原始值兜底。
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&decoded) {
                let ready = value.get("ready").and_then(Value::as_str).unwrap_or("");
                let len = value.get("len").and_then(Value::as_u64).unwrap_or(0);
                html = value.get("html").and_then(Value::as_str).unwrap_or("").to_string();
                // 挑战页特征：壳页 len 恒 ~4-5K 且标题是「百度百科」/含挑战脚本。
                // readyState=complete 且正文显著增长即视为挑战通过。
                if ready == "complete" && len > 20_000 {
                    challenge_done = true;
                    break;
                }
                // 非风控页（普通站点）complete + 正常体量即收工。
                if ready == "complete" && len > 3_000 {
                    challenge_done = true;
                    break;
                }
            } else {
                html = decoded;
                if html.len() > 3_000 {
                    challenge_done = true;
                    break;
                }
            }
        }
        let _ = challenge_done;
        let title: String = window.title().unwrap_or_default();
        let final_url: String = window
            .url()
            .map(|value| value.to_string())
            .unwrap_or(url.to_string());
        // 重定向后的最终地址必须仍落在公开网络（对齐 assertPublicWebUrl(finalUrl)）。
        if !final_url.starts_with("http://") && !final_url.starts_with("https://") {
            return Err("渲染后被重定向到非 http(s) 地址".to_string());
        }
        Ok::<_, String>((title, final_url, html))
    })
    .await;
    let (title, final_url, html) = match result {
        Ok(Ok(value)) => value,
        Ok(Err(error)) => {
            let _ = window.destroy();
            return Err(error);
        }
        Err(_) => {
            let _ = window.destroy();
            return Err("本地渲染网页超时".into());
        }
    };
    let _ = window.destroy();
    let content = html_document_to_text(&html);
    if content.chars().count() < 60 {
        return Err("本地渲染完成，但正文仍然过短".into());
    }
    // 正文落盘：全文写缓存文件，返回摘要（前 2000 字 + 缓存编号 + 总字符数）。
    let source_kind = web_source_kind(&final_url);
    let title_text = if title.trim().is_empty() { "未提供标题".to_string() } else { title.trim().to_string() };
    Ok(cache_webpage_text(&final_url, &title_text, &source_kind, &final_url, &content))
}

/// 抓取网页证据（对齐 fetchWebpageEvidence）：限定域名校验 + 最终地址复核。
pub async fn fetch_webpage_evidence(url_value: &str, allowed_hosts: &[String]) -> Result<String, String> {
    let trimmed = url_value.trim();
    assert_web_host_allowed(trimmed, allowed_hosts)?;
    let content = fetch_public_webpage(trimmed, 14000).await?;
    // 重定向后的最终地址也必须落在用户限定域名内。
    if let Some(final_url) = regex::Regex::new(r"(?m)^地址：(.+)$").unwrap().captures(&content).and_then(|caps| caps.get(1)) {
        assert_web_host_allowed(final_url.as_str().trim(), allowed_hosts)?;
    }
    Ok(content)
}

// ── 结果判定（对齐 isWebTool / webToolFailed / web*Failed / toolResultPreview）

#[allow(dead_code)]
pub fn is_web_tool(name: &str) -> bool {
    name == "search_web" || name == "fetch_webpage" || name == "fetch"
}

#[allow(dead_code)]
pub fn web_tool_failed(result: &str) -> bool {
    regex::Regex::new(r"^(?:网页工具执行失败|工具执行失败|网页相关性校验失败)").unwrap().is_match(result.trim())
}

#[allow(dead_code)]
pub fn web_search_returned_no_evidence(result: &str) -> bool {
    result.trim_start().starts_with("<web_search_empty ")
}

/// 从 <web_search_empty> 的「被过滤候选预览」里提取百科类 URL（最多 3 条），
/// 用于 runtime_web_status 注入时教模型「直接 fetch 这个 URL，别换词重搜」。
/// Bing 拆词命中单字字典页时，维基/百度百科候选即使 coverage 低也会被豁免
/// 规则保留——模型需要明确知道去 fetch 它。
pub fn web_search_empty_encyclopedia_urls(result: &str) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    for line in result.lines() {
        let trimmed = line.trim();
        // 预览行格式： "   https://baike.baidu.com/..." 或 "   https://zh.wikipedia.org/..."
        let Some(rest) = trimmed.strip_prefix("https://") else { continue };
        let host_end = rest.find('/').unwrap_or(rest.len());
        let host = &rest[..host_end];
        let is_encyclopedia = host.contains("baike.baidu.com")
            || host.contains("wikipedia.org")
            || host.contains("britannica.com")
            || host.contains("zh.wikipedia")
            || host.contains("en.wikipedia");
        if is_encyclopedia && !urls.contains(&trimmed.to_string()) {
            urls.push(trimmed.to_string());
            if urls.len() >= 3 {
                break;
            }
        }
    }
    urls
}

#[allow(dead_code)]
pub fn web_infrastructure_failed(result: &str) -> bool {
    web_tool_failed(result)
        && regex::Regex::new(r"(?is)(?:ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS 解析失败|ECONNREFUSED|代理连接失败|所有搜索入口均未返回候选结果[\s\S]{0,1200}成功 0/\d+)").unwrap().is_match(result)
}

#[allow(dead_code)]
pub fn tool_result_preview(result: &str) -> String {
    result.to_string()
}

pub fn iso_timestamp(millis: u128) -> String {
    paper_cache::iso_timestamp(millis)
}