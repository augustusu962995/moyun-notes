//! 系统级能力扩展（不引入额外 crate，降低构建/体积成本）
//!  * Windows 开机自启：写 HKCU\...\Run 注册表，用 reg.exe（系统自带），不依赖新依赖
//!  * AI 聊天：调用 OpenAI 兼容 /chat/completions（ ureq 已在依赖里 ）

use base64::Engine;
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::path::Path;

#[derive(Serialize, Deserialize)]
pub struct AutostartState {
    pub enabled: bool,
    pub supported: bool,
}

/// Windows 上 HKCU Run 项的键名
const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_NAME: &str = "InkNote";

fn run_reg(args: &[&str]) -> Result<String, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("reg")
            .args(args)
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .output()
            .map_err(|e| format!("无法执行注册表命令: {e}"))?;
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() { stdout } else { err });
        }
        Ok(stdout)
    }
    #[cfg(not(windows))]
    {
        let _ = args;
        Err("当前平台不支持开机自启".into())
    }
}

fn current_exe_quoted() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("无法获取程序路径: {e}"))?;
    // reg 的 REG_SZ 值用引号包住路径，支持带空格的目录
    Ok(format!("\"{}\"", exe.to_string_lossy()))
}

pub fn get_autostart() -> AutostartState {
    #[cfg(windows)]
    {
        match run_reg(&["query", RUN_KEY, "/v", RUN_NAME]) {
            Ok(out) => AutostartState {
                enabled: out.contains(RUN_NAME),
                supported: true,
            },
            Err(_) => AutostartState {
                enabled: false,
                supported: true,
            },
        }
    }
    #[cfg(not(windows))]
    {
        AutostartState {
            enabled: false,
            supported: false,
        }
    }
}

pub fn set_autostart(enabled: bool) -> Result<AutostartState, String> {
    #[cfg(windows)]
    {
        if enabled {
            let cmd = format!("{} --autostart", current_exe_quoted()?);
            run_reg(&["add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", &cmd, "/f"])?;
        } else {
            // 键不存在时 reg delete 会返回非 0，视为成功
            let _ = run_reg(&["delete", RUN_KEY, "/v", RUN_NAME, "/f"]);
        }
        Ok(get_autostart())
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("当前平台不支持开机自启".into())
    }
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AiConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    /// 识图模型（留空沿用 model）；需为支持图片输入的多模态模型，如 gpt-4o / qwen-vl-max / glm-4v
    #[serde(default)]
    pub vision_model: String,
    /// 语音识别模型（留空用 whisper-1）
    #[serde(default)]
    pub audio_model: String,
    /// 语音识别独立接口地址（留空沿用 base_url；用于对话/识图与语音不在同一服务商的情况，如 Groq/本地 whisper）
    #[serde(default)]
    pub audio_base_url: String,
    /// 语音识别独立 API Key（留空沿用 api_key）
    #[serde(default)]
    pub audio_api_key: String,
}

/// 把 base_url 规整成某类端点的完整 URL：base 可能已带 /v1，也可能直接就是完整端点
fn endpoint(base: &str, tail: &str) -> String {
    let b = base.trim().trim_end_matches('/');
    if b.ends_with(tail) {
        b.to_string()
    } else if b.ends_with("/chat/completions") || b.ends_with("/audio/transcriptions") {
        // 填了别的完整端点：去掉旧尾缀再拼
        let cut = b.rfind("/chat/completions").or_else(|| b.rfind("/audio/transcriptions")).unwrap_or(b.len());
        format!("{}{}", &b[..cut], tail)
    } else {
        format!("{}{}", b, tail)
    }
}

/// 把 AI 接口的 HTTP 错误翻译成人话（附服务商原始报错摘要，便于定位 Key / 模型 / 地址问题）
pub fn friendly_ai_error(code: u16, body: &str) -> String {
    let hint = match code {
        400 => "请求被拒绝：常见原因是模型名不对、模型不支持该功能，或参数不被接受",
        401 => "API Key 无效或已过期，请检查 Key 是否填对/是否被吊销",
        402 => "账户余额不足或未开通付费",
        403 => "没有权限访问该模型或接口（也可能账号/地区受限）",
        404 => "地址或模型不存在：检查接口地址是否以 /v1 结尾、模型名是否正确",
        408 => "请求超时，请检查网络",
        413 => "请求内容过大",
        429 => "请求太频繁或余额/额度不足，请稍后再试",
        500..=599 => "服务商暂时不可用（服务端错误），请稍后再试",
        _ => "接口返回错误",
    };
    let detail: String = body.chars().filter(|c| !c.is_control()).take(180).collect();
    if detail.trim().is_empty() {
        format!("{hint}（HTTP {code}）")
    } else {
        format!("{hint}（HTTP {code}：{}）", detail.trim())
    }
}

/// 统一的 POST JSON：返回响应 JSON；错误里带上响应体前 300 字，方便定位模型/Key 问题
fn post_json(url: &str, api_key: &str, body: &serde_json::Value, read_secs: u64, max_bytes: usize) -> Result<serde_json::Value, String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(read_secs))
        .build();
    let mut req = agent
        .post(url)
        .set("Content-Type", "application/json")
        .set("User-Agent", "InkNote-AI/1.0");
    if !api_key.trim().is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", api_key.trim()));
    }
    let body_str = serde_json::to_string(body).map_err(|e| e.to_string())?;
    let resp = req.send(body_str.as_bytes()).map_err(|e| match e {
        ureq::Error::Status(code, r) => {
            let mut buf = Vec::new();
            let _ = std::io::Read::take(&mut r.into_reader(), 4096).read_to_end(&mut buf);
            let t = String::from_utf8_lossy(&buf);
            friendly_ai_error(code, &t)
        }
        ureq::Error::Transport(t) => format!("连接 AI 接口失败: {t}"),
    })?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(max_bytes as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取 AI 响应失败: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("解析 AI 响应失败: {e}"))
}

/// 从 choices[0].message.content 提取文本（兼容 string 与分段数组两种格式）
fn extract_content(v: &serde_json::Value) -> String {
    let c = v
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|m| m.get("message"))
        .and_then(|m| m.get("content"));
    match c {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(arr)) => arr
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()).or_else(|| p.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// 调用 OpenAI 兼容的 chat/completions，返回助手文本
pub fn ai_chat(cfg: AiConfig, system: String, user: String, max_tokens: u32) -> Result<String, String> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("还没有配置 AI 接口地址".into());
    }
    let url = endpoint(base, "/chat/completions");
    let model = if cfg.model.trim().is_empty() { "gpt-4o-mini" } else { cfg.model.trim() };
    let body = serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": user }
        ],
        "temperature": 0.3,
        "max_tokens": max_tokens,
        "stream": false
    });
    let v = post_json(&url, &cfg.api_key, &body, 120, 2 * 1024 * 1024)?;
    let text = extract_content(&v);
    if text.is_empty() {
        return Err("AI 没有返回内容".into());
    }
    Ok(text)
}

/// 多模态识图：images 为 data URL（data:image/png;base64,...）；返回模型分析文本。
/// 用于截图/聊天记录/表格截图的内容提取与分析。
pub fn ai_vision(cfg: AiConfig, system: String, prompt: String, images: Vec<String>, max_tokens: u32) -> Result<String, String> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("还没有配置 AI 接口地址".into());
    }
    if images.is_empty() {
        return Err("请先添加要分析的截图或图片".into());
    }
    let url = endpoint(base, "/chat/completions");
    let model = if !cfg.vision_model.trim().is_empty() {
        cfg.vision_model.trim().to_string()
    } else if !cfg.model.trim().is_empty() {
        cfg.model.trim().to_string()
    } else {
        "gpt-4o-mini".to_string()
    };
    let mut parts: Vec<serde_json::Value> = Vec::new();
    parts.push(serde_json::json!({ "type": "text", "text": prompt }));
    for img in images.iter().take(8) {
        parts.push(serde_json::json!({ "type": "image_url", "image_url": { "url": img } }));
    }
    let body = serde_json::json!({
        "model": model,
        "messages": [
            { "role": "system", "content": system },
            { "role": "user", "content": parts }
        ],
        "temperature": 0.2,
        "max_tokens": max_tokens,
        "stream": false
    });
    let v = post_json(&url, &cfg.api_key, &body, 180, 4 * 1024 * 1024)?;
    let text = extract_content(&v);
    if text.is_empty() {
        return Err("AI 没有返回内容（当前模型可能不支持识图，请在设置里填写支持图片输入的识图模型）".into());
    }
    Ok(text)
}

/// 语音/音频转文字：data_url 为 audio/* 的 data URL（录音或上传的音频文件）。
/// 走 OpenAI 兼容的 /audio/transcriptions（multipart/form-data，模型默认 whisper-1）。
pub fn ai_transcribe(cfg: AiConfig, data_url: String, filename: String, language: String) -> Result<String, String> {
    let (mime, b64) = match data_url.split_once(',') {
        Some((head, payload)) if head.starts_with("data:") => {
            let mime = head.trim_start_matches("data:").split(';').next().unwrap_or("audio/webm").to_string();
            (mime, payload.to_string())
        }
        _ => (String::new(), data_url),
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("音频数据解码失败: {e}"))?;
    let mime = if mime.is_empty() { "audio/webm".to_string() } else { mime };
    transcribe_bytes(&cfg, bytes, &mime, &filename, &language)
}

/// 直接读本地录音文件做转写（手机端原生录音走这里，避免大文件 base64 往返 IPC）。
pub fn ai_transcribe_file(cfg: AiConfig, path: String, filename: String, language: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("读取录音文件失败: {e}"))?;
    let ext = Path::new(&filename)
        .extension()
        .or_else(|| Path::new(&path).extension())
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "m4a" | "mp4" => "audio/mp4",
        "wav" => "audio/wav",
        "mp3" | "mpeg" | "mpga" => "audio/mpeg",
        "ogg" | "opus" => "audio/ogg",
        "webm" => "audio/webm",
        "aac" => "audio/aac",
        "amr" => "audio/amr",
        "flac" => "audio/flac",
        _ => "application/octet-stream",
    };
    let fname = if filename.trim().is_empty() { format!("audio.{ext}") } else { filename };
    transcribe_bytes(&cfg, bytes, mime, &fname, &language)
}

/// 发言人标签：OpenAI 的 diarize 模型返回 "A" / "B" / "1" 这类短标识
fn speaker_label(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return "说话人".to_string();
    }
    let short_ascii = s.chars().count() <= 3 && s.chars().all(|c| c.is_ascii_alphanumeric());
    if short_ascii { format!("说话人{}", s.to_uppercase()) } else { s.to_string() }
}

/// 把 diarized_json 的 segments 合并成「说话人A：…… / 说话人B：……」逐段文字稿。
/// 同一位发言人连续的多段合并到一行；没有 segments 时返回 None 由调用方退回 text 字段。
pub fn format_diarized(v: &serde_json::Value) -> Option<String> {
    let segs = v.get("segments")?.as_array()?;
    let mut out = String::new();
    let mut last = String::new();
    let mut count = 0usize;
    for seg in segs {
        let txt = seg.get("text").and_then(|x| x.as_str()).unwrap_or("").trim();
        if txt.is_empty() {
            continue;
        }
        let spk = seg.get("speaker").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
        if count == 0 || spk != last {
            if count > 0 {
                out.push('\n');
            }
            out.push_str(&format!("{}：{}", speaker_label(&spk), txt));
            last = spk.clone();
        } else {
            let tail_ws = out.chars().last().map(|c| c.is_whitespace()).unwrap_or(true);
            if !tail_ws {
                out.push(' ');
            }
            out.push_str(txt);
        }
        count += 1;
    }
    if count == 0 { None } else { Some(out) }
}

fn transcribe_bytes(cfg: &AiConfig, bytes: Vec<u8>, mime: &str, filename: &str, language: &str) -> Result<String, String> {
    let base = if cfg.audio_base_url.trim().is_empty() {
        cfg.base_url.trim().trim_end_matches('/').to_string()
    } else {
        cfg.audio_base_url.trim().trim_end_matches('/').to_string()
    };
    if base.is_empty() {
        return Err("还没有配置 AI 接口地址".into());
    }
    let url = endpoint(&base, "/audio/transcriptions");
    let audio_key = if cfg.audio_api_key.trim().is_empty() { cfg.api_key.trim() } else { cfg.audio_api_key.trim() };
    if bytes.is_empty() {
        return Err("音频内容为空".into());
    }
    if bytes.len() > 24 * 1024 * 1024 {
        return Err("录音超过约 24MB（约 45 分钟），请分段录制后再分别总结".into());
    }
    let mime = if mime.is_empty() { "audio/webm" } else { mime };
    let model = if cfg.audio_model.trim().is_empty() { "whisper-1" } else { cfg.audio_model.trim() };
    let safe_name: String = filename.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-').collect();
    let fname = if safe_name.is_empty() { "audio.webm".to_string() } else { safe_name };
    // 支持说话人分离的模型（如 gpt-4o-transcribe-diarize）：按段返回带 speaker 的逐字稿
    let diarize = model.to_lowercase().contains("diarize");

    let boundary = "----InkNoteAudioBoundary7MA4YWxkTrZu0gW";
    let mut body: Vec<u8> = Vec::new();
    let mut field = |name: &str, value: &str| {
        body.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n").as_bytes());
    };
    field("model", model);
    if !language.trim().is_empty() {
        field("language", language.trim());
    }
    if diarize {
        field("response_format", "diarized_json");
        field("chunking_strategy", "auto");
    }
    body.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{fname}\"\r\nContent-Type: {mime}\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(&bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(300))
        .build();
    let mut req = agent
        .post(&url)
        .set("Content-Type", &format!("multipart/form-data; boundary={boundary}"))
        .set("User-Agent", "InkNote-AI/1.0");
    if !audio_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", audio_key));
    }
    let resp = req.send(body.as_slice()).map_err(|e| match e {
        ureq::Error::Status(code, r) => {
            let mut buf = Vec::new();
            let _ = std::io::Read::take(&mut r.into_reader(), 4096).read_to_end(&mut buf);
            let txt = String::from_utf8_lossy(&buf).to_string();
            let extra = if code == 404 || code == 400 {
                "。若该服务商不提供 /audio/transcriptions 语音转写，请在「编辑」里填独立语音接口地址/Key（如 OpenAI whisper-1、Groq whisper）"
            } else { "" };
            format!("{}{}", friendly_ai_error(code, &txt), extra)
        }
        ureq::Error::Transport(t) => format!("连接语音识别接口失败: {t}"),
    })?;
    let mut out = Vec::new();
    resp.into_reader()
        .take(4 * 1024 * 1024)
        .read_to_end(&mut out)
        .map_err(|e| format!("读取语音识别结果失败: {e}"))?;
    if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&out) {
        if let Some(err) = v.get("error").and_then(|e| e.get("message")).and_then(|x| x.as_str()) {
            return Err(format!("语音识别失败: {err}"));
        }
        if diarize {
            if let Some(t) = format_diarized(&v) {
                return Ok(t.chars().take(60000).collect());
            }
        }
        if let Some(t) = v.get("text").and_then(|x| x.as_str()) {
            return Ok(t.trim().to_string());
        }
    }
    let plain = String::from_utf8_lossy(&out).trim().to_string();
    if plain.is_empty() { Err("语音识别没有返回内容".into()) } else { Ok(plain.chars().take(60000).collect()) }
}

/// 测试 AI 配置是否可用
pub fn ai_test(cfg: AiConfig) -> Result<String, String> {
    let reply = ai_chat(
        cfg,
        "你是一个连通性测试助手。".into(),
        "请只回复两个字：正常".into(),
        16,
    )?;
    Ok(reply.chars().take(80).collect())
}

/// 拉取服务商可用模型列表（GET {baseUrl}/models），供设置页下拉选择，不必手打模型名
pub fn ai_list_models(cfg: &AiConfig) -> Result<Vec<String>, String> {
    let base = cfg.base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err("还没有配置 AI 接口地址".into());
    }
    let url = endpoint(base, "/models");
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(25))
        .build();
    let mut req = agent.get(&url).set("User-Agent", "InkNote-AI/1.0");
    if !cfg.api_key.trim().is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", cfg.api_key.trim()));
    }
    let resp = req.call().map_err(|e| match e {
        ureq::Error::Status(code, r) => {
            let mut buf = Vec::new();
            let _ = std::io::Read::take(&mut r.into_reader(), 4096).read_to_end(&mut buf);
            friendly_ai_error(code, &String::from_utf8_lossy(&buf))
        }
        ureq::Error::Transport(t) => format!("连接 AI 接口失败: {t}"),
    })?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(2 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取模型列表失败: {e}"))?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).map_err(|e| format!("解析模型列表失败: {e}"))?;
    let arr = v.get("data").and_then(|d| d.as_array()).or_else(|| v.as_array());
    let mut ids: Vec<String> = match arr {
        Some(a) => a
            .iter()
            .filter_map(|m| {
                m.get("id")
                    .or_else(|| m.get("name"))
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
            })
            .collect(),
        None => Vec::new(),
    };
    ids.sort();
    ids.dedup();
    ids.truncate(300);
    if ids.is_empty() {
        return Err("该服务商没有返回模型列表，请手动填写模型名".into());
    }
    Ok(ids)
}

/// 生成 0.25 秒 16kHz 单声道 16bit 静音 WAV 的 data URL，用于探测语音转写接口
fn probe_wav_data_url() -> String {
    use base64::Engine;
    let samples: u32 = 4000; // 0.25s @ 16kHz
    let data_len = samples * 2;
    let mut w = Vec::with_capacity(44 + data_len as usize);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + data_len).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes()); // PCM
    w.extend_from_slice(&1u16.to_le_bytes()); // mono
    w.extend_from_slice(&16000u32.to_le_bytes());
    w.extend_from_slice(&(16000u32 * 2).to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&data_len.to_le_bytes());
    w.resize(44 + data_len as usize, 0);
    format!("data:audio/wav;base64,{}", base64::engine::general_purpose::STANDARD.encode(&w))
}

/// 分项连通性测试：chat（对话）/ vision（识图，1x1 测试图）/ audio（语音转写，0.25s 静音 WAV）
pub fn ai_probe(cfg: &AiConfig, kind: &str) -> Result<String, String> {
    match kind {
        "chat" | "" => {
            let reply = ai_chat(
                cfg.clone(),
                "你是一个连通性测试助手。".into(),
                "请只回复两个字：正常".into(),
                16,
            )?;
            Ok(format!("对话正常：{}", reply.chars().take(40).collect::<String>()))
        }
        "vision" => {
            const PNG_1X1: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
            let reply = ai_vision(
                cfg.clone(),
                "你是一个连通性测试助手。".into(),
                "这是一张 1x1 像素的测试图，请只回复一个字：好".into(),
                vec![PNG_1X1.to_string()],
                8,
            )?;
            Ok(format!("识图正常：{}", reply.chars().take(40).collect::<String>()))
        }
        "audio" => {
            let out = ai_transcribe(cfg.clone(), probe_wav_data_url(), "probe.wav".into(), "zh".into())?;
            if out.trim().is_empty() {
                Ok("语音接口可用（静音测试返回空文本属正常）".into())
            } else {
                Ok(format!("语音接口可用：{}", out.chars().take(30).collect::<String>()))
            }
        }
        other => Err(format!("不支持的测试类型: {other}")),
    }
}

#[cfg(test)]
mod ai_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn mock(status_body: &'static str) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        thread::spawn(move || {
            for _ in 0..8 {
                let Ok((mut s, _)) = l.accept() else { break };
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(3)));
                let mut data = Vec::new();
                let mut tmp = [0u8; 4096];
                loop {
                    match s.read(&mut tmp) {
                        Ok(0) => break,
                        Ok(n) => {
                            data.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&data[..pos]).to_lowercase();
                                let cl = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
                                if data.len() >= pos + 4 + cl { break; }
                            }
                        }
                        Err(_) => break,
                    }
                }
                if data.starts_with(b"POST") {
                    let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", status_body.len(), status_body);
                    let _ = s.write_all(resp.as_bytes());
                    break;
                }
            }
        });
        format!("http://{}", addr)
    }

    fn cfg(base: String) -> AiConfig {
        AiConfig { base_url: base, api_key: "k".into(), model: "m".into(), vision_model: String::new(), audio_model: String::new(), audio_base_url: String::new(), audio_api_key: String::new() }
    }

    #[test]
    fn endpoint_normalizes_base() {
        assert_eq!(endpoint("https://api.example.com/v1", "/chat/completions"), "https://api.example.com/v1/chat/completions");
        assert_eq!(endpoint("https://api.example.com/v1/", "/audio/transcriptions"), "https://api.example.com/v1/audio/transcriptions");
        assert_eq!(endpoint("https://api.example.com/v1/chat/completions", "/audio/transcriptions"), "https://api.example.com/v1/audio/transcriptions");
        assert_eq!(endpoint("https://api.example.com/v1/audio/transcriptions", "/audio/transcriptions"), "https://api.example.com/v1/audio/transcriptions");
    }

    #[test]
    fn ai_config_deserializes_camel_case() {
        let c: AiConfig = serde_json::from_str(
            r#"{"baseUrl":"https://api.example.com/v1","apiKey":"sk-1","model":"gpt-4o-mini","visionModel":"gpt-4o","audioModel":"whisper-1","audioBaseUrl":"https://audio.example.com/v1","audioApiKey":"sk-2"}"#
        ).unwrap();
        assert_eq!(c.base_url, "https://api.example.com/v1");
        assert_eq!(c.api_key, "sk-1");
        assert_eq!(c.model, "gpt-4o-mini");
        assert_eq!(c.vision_model, "gpt-4o");
        assert_eq!(c.audio_model, "whisper-1");
        assert_eq!(c.audio_base_url, "https://audio.example.com/v1");
        assert_eq!(c.audio_api_key, "sk-2");
        // 老配置缺新字段也能读（serde default）
        let old: AiConfig = serde_json::from_str(r#"{"baseUrl":"u","apiKey":"k","model":"m"}"#).unwrap();
        assert!(old.audio_base_url.is_empty() && old.audio_api_key.is_empty());
    }

    #[test]
    fn extract_content_supports_string_and_parts() {
        let s = serde_json::json!({"choices":[{"message":{"content":"hello"}}]});
        assert_eq!(extract_content(&s), "hello");
        let p = serde_json::json!({"choices":[{"message":{"content":[{"type":"text","text":"a"},{"type":"text","text":"b"}]}}]});
        assert_eq!(extract_content(&p), "ab");
        assert_eq!(extract_content(&serde_json::json!({})), "");
    }

    #[test]
    #[ignore = "manual local TCP mock; run with: cargo test --lib ai_tests -- --ignored"]
    fn vision_and_transcribe_end_to_end() {
        let base = mock(r#"{"choices":[{"message":{"content":"识别结果"}}]}"#);
        let out = ai_vision(cfg(base), "sys".into(), "prompt".into(), vec!["data:image/png;base64,AAAA".into()], 100).unwrap();
        assert_eq!(out, "识别结果");

        let base2 = mock(r#"{"text":"你好世界"}"#);
        let out2 = ai_transcribe(cfg(base2), "data:audio/webm;base64,AAAA".into(), "a.webm".into(), "zh".into()).unwrap();
        assert_eq!(out2, "你好世界");

        let base3 = mock(r#"{"choices":[{"message":{"content":"正常"}}]}"#);
        assert_eq!(ai_chat(cfg(base3), "s".into(), "u".into(), 16).unwrap(), "正常");
    }

    /// 通用 mock：应答 1 次请求（任意方法），返回指定状态行与 JSON 体
    fn mock_raw(status: &'static str, body: &'static str) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(3)));
                let mut data = Vec::new();
                let mut tmp = [0u8; 4096];
                loop {
                    match s.read(&mut tmp) {
                        Ok(0) => break,
                        Ok(n) => {
                            data.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&data[..pos]).to_lowercase();
                                let chunked = head.contains("transfer-encoding: chunked");
                                let cl = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
                                let body_part = &data[pos + 4..];
                                if chunked {
                                    // ureq 对无固定长度的请求体用 chunked：读到终止块 0\r\n\r\n 才算收完
                                    if body_part.windows(5).any(|w| w == b"0\r\n\r\n") { break; }
                                } else if data.len() >= pos + 4 + cl {
                                    break;
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                let resp = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = s.write_all(resp.as_bytes());
            }
        });
        format!("http://{}", addr)
    }

    #[test]
    fn friendly_error_translates_common_status_codes() {
        let e401 = friendly_ai_error(401, r#"{"error":{"message":"Incorrect API key"}}"#);
        assert!(e401.contains("API Key 无效"), "{e401}");
        assert!(e401.contains("HTTP 401") && e401.contains("Incorrect API key"), "{e401}");
        let e404 = friendly_ai_error(404, "");
        assert!(e404.contains("地址或模型不存在") && e404.contains("HTTP 404"), "{e404}");
        let e429 = friendly_ai_error(429, "rate limit");
        assert!(e429.contains("额度") && e429.contains("rate limit"), "{e429}");
        let e503 = friendly_ai_error(503, "");
        assert!(e503.contains("服务商暂时不可用"), "{e503}");
    }

    #[test]
    fn list_models_sorts_dedups_and_limits() {
        let base = mock_raw("200 OK", r#"{"data":[{"id":"b-model"},{"id":"a-model"},{"id":"b-model"}]}"#);
        let c = cfg(base);
        assert_eq!(ai_list_models(&c).unwrap(), vec!["a-model".to_string(), "b-model".to_string()]);
        // 401 被翻译成人话
        let base2 = mock_raw("401 Unauthorized", r#"{"error":{"message":"Incorrect API key provided"}}"#);
        let err = ai_list_models(&cfg(base2)).unwrap_err();
        assert!(err.contains("API Key 无效") && err.contains("HTTP 401"), "{err}");
    }

    #[test]
    fn probe_vision_and_audio() {
        let base = mock_raw("200 OK", r#"{"choices":[{"message":{"content":"好"}}]}"#);
        let msg = ai_probe(&cfg(base), "vision").unwrap();
        assert!(msg.contains("识图正常"), "{msg}");
        let base2 = mock_raw("200 OK", r#"{"text":""}"#);
        let msg2 = ai_probe(&cfg(base2), "audio").unwrap();
        assert!(msg2.contains("语音接口可用"), "{msg2}");
        let base3 = mock_raw("200 OK", r#"{"choices":[{"message":{"content":"正常"}}]}"#);
        let msg3 = ai_probe(&cfg(base3), "chat").unwrap();
        assert!(msg3.contains("对话正常") && msg3.contains("正常"), "{msg3}");
    }

    #[test]
    fn probe_wav_is_valid_wav_data_url() {
        let u = probe_wav_data_url();
        assert!(u.starts_with("data:audio/wav;base64,"));
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(u.split_once(',').unwrap().1).unwrap();
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WAVE");
        assert!(bytes.len() > 8000);
    }

    #[test]
    #[ignore = "manual live network check; run with: cargo test --lib live_ -- --ignored --nocapture"]
    fn live_openai_invalid_key_is_translated() {
        let c = AiConfig {
            base_url: "https://api.openai.com/v1".into(),
            api_key: "sk-invalid-for-connectivity-test".into(),
            model: "gpt-4o-mini".into(),
            vision_model: String::new(),
            audio_model: String::new(),
            audio_base_url: String::new(),
            audio_api_key: String::new(),
        };
        let err = ai_list_models(&c).unwrap_err();
        println!("LIVE [openai] ai_list_models error: {err}");
        // DeepSeek 国内可直连：用无效 Key 验证真实 HTTP 401 被翻译成人话
        let d = AiConfig { base_url: "https://api.deepseek.com/v1".into(), api_key: "sk-invalid-for-connectivity-test".into(), ..c };
        let err2 = ai_list_models(&d).unwrap_err();
        println!("LIVE [deepseek] ai_list_models error: {err2}");
        assert!(err2.contains("HTTP 401") && err2.contains("API Key 无效"), "unexpected deepseek error: {err2}");
    }
    #[test]
    fn diarized_segments_format_speaker_turns() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{"text":"大家好 我们开始 好的","segments":[
                {"speaker":"A","text":"大家好","start":0,"end":1.2},
                {"speaker":"A","text":"我们开始","start":1.2,"end":2.4},
                {"speaker":"B","text":"好的","start":2.5,"end":3.0}]}"#,
        )
        .unwrap();
        let out = format_diarized(&v).unwrap();
        assert_eq!(out, "说话人A：大家好 我们开始\n说话人B：好的");
        assert!(format_diarized(&serde_json::json!({"text":"only"})).is_none());
    }

    #[test]
    fn transcribe_file_uses_audio_mime_and_diarize_fields() {
        use std::io::Write;
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
        thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                let mut got = Vec::new();
                let mut tmp = [0u8; 8192];
                loop {
                    match s.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            got.extend_from_slice(&tmp[..n]);
                            if let Some(pos) = got.windows(4).position(|w| w == b"\r\n\r\n") {
                                let head = String::from_utf8_lossy(&got[..pos]).to_lowercase();
                                if head.contains("transfer-encoding: chunked") {
                                    // ureq 对切片请求体会用 chunked 编码，读到终止块才算收完
                                    if got.windows(7).any(|w| w == b"\r\n0\r\n\r\n") || got.ends_with(b"0\r\n\r\n") { break; }
                                } else {
                                    let cl = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse::<usize>().ok()).unwrap_or(0);
                                    if got.len() >= pos + 4 + cl { break; }
                                }
                            }
                        }
                    }
                }
                let _ = tx.send(got);
                let body = r#"{"text":"hello","segments":[{"speaker":"A","text":"你好"},{"speaker":"B","text":"在的"}]}"#;
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = s.write_all(resp.as_bytes());
            }
        });
        let dir = std::env::temp_dir().join("inknote-rec-test");
        let _ = std::fs::create_dir_all(&dir);
        let f = dir.join("rec-test.m4a");
        std::fs::write(&f, b"FAKEAUDIO").unwrap();
        let mut c = cfg(format!("http://{addr}"));
        c.audio_model = "gpt-4o-transcribe-diarize".into();
        let out = ai_transcribe_file(c, f.to_string_lossy().to_string(), "rec-test.m4a".into(), "zh".into()).unwrap();
        assert_eq!(out, "说话人A：你好\n说话人B：在的");
        let raw = rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or_default();
        let text = String::from_utf8_lossy(&raw);
        assert!(text.contains("response_format") && text.contains("diarized_json"), "missing diarize fields");
        assert!(text.contains("audio/mp4") && text.contains("rec-test.m4a"), "missing m4a mime/filename");
        let _ = std::fs::remove_file(&f);
    }

}
