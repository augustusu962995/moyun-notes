//! 网页剪藏后端：抓取网页 HTML 与正文图片。
//!
//! 分工：
//!  * Rust 负责联网（不受 WebView 的 CSP / CORS 限制）、字符集解码、图片落库为附件；
//!  * 前端用 DOMParser 做正文提取与块转换（见 `ui/js/clipper.js`）。
//!
//! 安全与体量：只允许 http/https；限制重定向、超时、响应体大小；图片按实际字节魔数识别格式，
//! 仅接受常见位图（png / jpeg / gif / webp / bmp），不落盘 SVG 等可执行内容。

use crate::store;
use crate::AssetMeta;
use base64::Engine;
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

const MAX_HTML_BYTES: usize = 6 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 8 * 1024 * 1024;
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Serialize)]
pub struct FetchedPage {
    /// 跟随重定向后的最终地址（用于解析相对链接 / 图片）
    pub url: String,
    pub content_type: String,
    pub html: String,
}

fn normalize_url(raw: &str) -> Result<String, String> {
    let t = raw.trim();
    if t.is_empty() {
        return Err("请输入网页地址".into());
    }
    if t.len() > 4096 {
        return Err("网页地址过长".into());
    }
    let lower = t.to_ascii_lowercase();
    // 带非 http(s) 协议（javascript: / file: / data: / ftp: 等）直接拒绝
    if let Some(idx) = t.find(':') {
        let prefix = &t[..idx];
        let looks_scheme = !prefix.is_empty()
            && prefix.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            && prefix.chars().all(|c| c.is_ascii_alphabetic());
        if looks_scheme && !lower.starts_with("http://") && !lower.starts_with("https://") {
            return Err("只支持 http / https 网页地址".into());
        }
    }
    let with_scheme = if t.contains("://") {
        t.to_string()
    } else {
        format!("https://{t}")
    };
    let lower = with_scheme.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err("只支持 http / https 网页地址".into());
    }
    if with_scheme.contains(char::is_whitespace) {
        return Err("网页地址里不能有空格，请检查链接".into());
    }
    Ok(with_scheme)
}

fn build_agent(timeout_secs: u64) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(timeout_secs))
        .timeout_write(Duration::from_secs(10))
        .redirects(6)
        .build()
}

fn status_hint(code: u16) -> &'static str {
    match code {
        401 | 403 => "网页拒绝访问（可能需要登录，或站点有反爬限制）",
        404 => "网页不存在（404）",
        410 => "网页已失效（410）",
        429 => "访问太频繁，被站点限流了，请稍后再试",
        500..=599 => "网站服务器暂时出错",
        _ => "网页返回了错误状态",
    }
}

fn transport_message(e: &ureq::Transport) -> String {
    let s = e.to_string();
    if s.contains("timed out") || s.contains("timeout") || s.contains("Timed out") {
        return "访问超时：网络不通，或这个网站响应太慢".into();
    }
    if s.contains("certificate") || s.contains("SSL") || s.contains("TLS") {
        return format!("HTTPS 证书/加密连接失败：{s}");
    }
    if s.contains("dns") || s.contains("resolve") || s.contains("Name or service not known") {
        return format!("域名解析失败：{s}");
    }
    format!("网络请求失败：{s}")
}

fn charset_from_content_type(content_type: &str) -> Option<String> {
    let lower = content_type.to_ascii_lowercase();
    let idx = lower.find("charset=")?;
    let rest = &content_type[idx + 8..];
    let token = rest
        .trim_start()
        .trim_start_matches('"')
        .trim_start_matches('\'')
        .split(|c: char| c == ';' || c == ' ' || c == '\t' || c == '"' || c == '\'' || c == '\r' || c == '\n')
        .next()
        .unwrap_or("")
        .trim();
    if token.is_empty() {
        None
    } else {
        Some(token.to_string())
    }
}

/// 从 HTML 前 4KB 里找 `<meta charset="...">` / `content="text/html; charset=..."`
fn sniff_meta_charset(bytes: &[u8]) -> Option<String> {
    let head = &bytes[..bytes.len().min(4096)];
    let text: String = head.iter().map(|&b| b as char).collect::<String>().to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(rel) = text[search_from..].find("charset") {
        let idx = search_from + rel;
        let rest = &text[idx + 7..];
        let trimmed = rest.trim_start().trim_start_matches('=').trim_start();
        let trimmed = trimmed.trim_start_matches('"').trim_start_matches('\'');
        let token: String = trimmed
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .collect();
        if !token.is_empty() && token != "charset" {
            return Some(token);
        }
        search_from = idx + 7;
    }
    // 有些页面把 charset 的值写成 content="text/html;charset=gb2312"：上面已覆盖
    None
}

/// 按 Content-Type charset → HTML meta charset → UTF-8（失败回退 GB18030）的顺序解码。
pub fn decode_html(bytes: &[u8], content_type: &str) -> String {
    let label = charset_from_content_type(content_type)
        .or_else(|| sniff_meta_charset(bytes));
    if let Some(enc) = label
        .as_deref()
        .and_then(|l| encoding_rs::Encoding::for_label(l.as_bytes()))
    {
        let (text, _, _) = enc.decode(bytes);
        return text.into_owned();
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let (text, _, _) = encoding_rs::GB18030.decode(bytes);
            text.into_owned()
        }
    }
}

fn looks_like_html(text: &str) -> bool {
    let head = text[..text.len().min(2048)].to_ascii_lowercase();
    head.contains("<html") || head.contains("<!doctype") || head.contains("<body") || head.contains("<head") || head.contains("<article") || head.contains("<div")
}

/// 抓取网页并解码为 HTML 文本。
pub fn fetch_page(raw_url: &str) -> Result<FetchedPage, String> {
    let url = normalize_url(raw_url)?;
    let agent = build_agent(18);
    let resp = agent
        .get(&url)
        .set("User-Agent", UA)
        .set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.6")
        .set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.6")
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code, _) => format!("{}（HTTP {code}）", status_hint(code)),
            ureq::Error::Transport(t) => transport_message(&t),
        })?;
    let final_url = resp.get_url().to_string();
    let content_type = resp.header("content-type").unwrap_or("").to_string();
    let ct_lower = content_type.to_ascii_lowercase();
    let is_text = ct_lower.is_empty()
        || ct_lower.contains("html")
        || ct_lower.contains("xml")
        || ct_lower.starts_with("text/plain");
    if !is_text {
        return Err(format!(
            "这个地址不是网页（Content-Type: {}），请粘贴网页链接而不是图片/文件/接口地址",
            content_type.split(';').next().unwrap_or("").trim()
        ));
    }
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(MAX_HTML_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取网页失败：{e}"))?;
    if bytes.len() > MAX_HTML_BYTES {
        return Err("网页太大了（超过 6 MB），无法剪藏".into());
    }
    let html = decode_html(&bytes, &content_type);
    if !looks_like_html(&html) {
        return Err("返回的内容不像网页（可能是接口数据或被拦截页面）".into());
    }
    Ok(FetchedPage {
        url: final_url,
        content_type,
        html,
    })
}

/// 通过文件头魔数识别位图格式，返回扩展名与 MIME；不支持的类型返回 None。
fn sniff_image(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(("png", "image/png"))
    } else if bytes.len() > 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Some(("jpg", "image/jpeg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("gif", "image/gif"))
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("webp", "image/webp"))
    } else if bytes.len() > 2 && &bytes[0..2] == b"BM" {
        Some(("bmp", "image/bmp"))
    } else {
        None
    }
}

/// 下载正文图片并作为附件入库，返回可直接渲染的 data URL。
pub fn fetch_image(dir: &Path, raw_url: &str, referer: &str) -> Result<AssetMeta, String> {
    let url = normalize_url(raw_url)?;
    let agent = build_agent(15);
    let mut req = agent
        .get(&url)
        .set("User-Agent", UA)
        .set("Accept", "image/avif,image/webp,image/apng,image/*,*/*;q=0.8");
    if !referer.trim().is_empty() {
        req = req.set("Referer", referer.trim());
    }
    let resp = req.call().map_err(|e| match e {
        ureq::Error::Status(code, _) => format!("图片下载失败（HTTP {code}）"),
        ureq::Error::Transport(t) => transport_message(&t),
    })?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(MAX_IMAGE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取图片失败：{e}"))?;
    if bytes.is_empty() {
        return Err("图片内容为空".into());
    }
    if bytes.len() > MAX_IMAGE_BYTES {
        return Err("图片太大（超过 8 MB），已跳过".into());
    }
    let (ext, mime) = sniff_image(&bytes)
        .ok_or_else(|| "图片格式不支持（仅支持 PNG / JPG / GIF / WebP / BMP）".to_string())?;
    store::ensure_layout(dir)?;
    let asset = store::put_asset(dir, &bytes, ext)?;
    let data_url = format!(
        "data:{};base64,{}",
        mime,
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    );
    Ok(AssetMeta {
        asset,
        name: url
            .split('/')
            .last()
            .unwrap_or("image")
            .split('?')
            .next()
            .unwrap_or("image")
            .to_string(),
        size: bytes.len() as u64,
        mime: mime.to_string(),
        data_url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_url_adds_scheme_and_rejects_other_schemes() {
        assert_eq!(normalize_url("example.com/a").unwrap(), "https://example.com/a");
        assert_eq!(normalize_url(" http://a.cn/x ").unwrap(), "http://a.cn/x");
        assert!(normalize_url("").is_err());
        assert!(normalize_url("file:///C:/a.html").is_err());
        assert!(normalize_url("javascript:alert(1)").is_err());
        assert!(normalize_url("https://a b.cn").is_err());
    }

    #[test]
    fn charset_parsing_handles_quotes_and_params() {
        assert_eq!(charset_from_content_type("text/html; charset=utf-8").as_deref(), Some("utf-8"));
        assert_eq!(charset_from_content_type("text/html; charset=\"GBK\"; foo=1").as_deref(), Some("GBK"));
        assert_eq!(charset_from_content_type("text/html"), None);
        let meta = "<html><head><meta charset=\"gb2312\"></head><body>中文</body></html>".as_bytes();
        assert_eq!(sniff_meta_charset(meta).as_deref(), Some("gb2312"));
        let meta2 = "<meta http-equiv=\"Content-Type\" content=\"text/html; charset=big5\">".as_bytes();
        assert_eq!(sniff_meta_charset(meta2).as_deref(), Some("big5"));
    }

    #[test]
    fn decode_html_handles_utf8_gbk_and_header_priority() {
        let utf8 = "<html>你好世界</html>".as_bytes();
        assert!(decode_html(utf8, "text/html; charset=utf-8").contains("你好世界"));
        // 没有声明时：合法 UTF-8 按 UTF-8
        assert!(decode_html(utf8, "text/html").contains("你好世界"));
        // GBK 编码 + HTTP 头声明
        let (gbk, _, _) = encoding_rs::GBK.encode("<html><body>腾讯新闻：今日要闻</body></html>");
        let out = decode_html(&gbk, "text/html; charset=gbk");
        assert!(out.contains("腾讯新闻：今日要闻"), "{out}");
        // GBK 编码 + 仅 meta 声明
        let (gbk2, _, _) = encoding_rs::GBK.encode("<html><head><meta charset=gbk></head><body>网页剪藏测试</body></html>");
        let out2 = decode_html(&gbk2, "text/html");
        assert!(out2.contains("网页剪藏测试"), "{out2}");
        // 无任何声明但字节是 GBK：UTF-8 解码失败后回退 GB18030
        let (gbk3, _, _) = encoding_rs::GB18030.encode("正文内容");
        assert!(decode_html(&gbk3, "").contains("正文内容"));
    }

    #[test]
    fn image_magic_sniffing() {
        assert_eq!(sniff_image(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]), Some(("png", "image/png")));
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF, 0xE0]), Some(("jpg", "image/jpeg")));
        assert_eq!(sniff_image(b"GIF89a...."), Some(("gif", "image/gif")));
        assert_eq!(sniff_image(b"RIFF1234WEBPVP8 "), Some(("webp", "image/webp")));
        assert_eq!(sniff_image(b"BM1234"), Some(("bmp", "image/bmp")));
        assert_eq!(sniff_image(b"<svg xmlns"), None);
        assert_eq!(sniff_image(b""), None);
    }
}
