//! 系统 OCR：调用 Windows 自带的 Windows.Media.Ocr（离线、免配置、免 API Key）。
//! 非 Windows 平台返回清晰提示，前端引导改用「AI 识别」的识图功能。

use base64::Engine;

/// 系统 OCR 单张图片上限（解码后的字节数）
const MAX_OCR_BYTES: usize = 24 * 1024 * 1024;

/// 解析 `data:image/...;base64,...`，返回 (mime, 原始字节)。
fn decode_data_url(data_url: &str) -> Result<(String, Vec<u8>), String> {
    let s = data_url.trim();
    let comma = s.find(',').ok_or_else(|| "图片数据格式不正确".to_string())?;
    let meta = &s[..comma];
    if !meta.starts_with("data:") || !meta.to_ascii_lowercase().contains(";base64") {
        return Err("图片数据格式不正确（需要 base64 data URL）".into());
    }
    let mime = meta[5..]
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let raw = &s[comma + 1..];
    let clean: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(clean.as_bytes())
        .map_err(|_| "图片解码失败：数据不是有效的 base64".to_string())?;
    Ok((mime, bytes))
}

/// 按字节魔数判断图片扩展名（Windows OCR 通过 BitmapDecoder 解码，扩展名用于临时文件）。
fn image_ext(mime: &str, bytes: &[u8]) -> Result<&'static str, String> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Ok("png")
    } else if bytes.len() > 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Ok("jpg")
    } else if bytes.len() > 2 && &bytes[0..2] == b"BM" {
        Ok("bmp")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Ok("gif")
    } else if bytes.len() > 4 && (&bytes[0..4] == b"II*\0" || &bytes[0..4] == b"MM\0*") {
        Ok("tif")
    } else if mime == "image/webp" || (bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP") {
        Err("系统 OCR 不支持 WebP 图片，请换成 PNG / JPG 后再试".into())
    } else {
        Err("不支持的图片格式（系统 OCR 支持 PNG / JPG / BMP / GIF / TIFF）".into())
    }
}

fn is_cjk(c: char) -> bool {
    matches!(c as u32, 0x4E00..=0x9FFF | 0x3400..=0x4DBF | 0x3000..=0x303F | 0xFF00..=0xFFEF | 0x20000..=0x2FA1F)
}

/// 整理 OCR 文本：去掉行首尾空白、合并汉字之间多余的空格、丢弃空行。
/// Windows OCR 对中文常按“词”分词并用空格拼接，直接落进笔记会多出很多空格。
pub fn tidy_ocr_text(raw: &str) -> String {
    let mut lines = Vec::new();
    for line in raw.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let chars: Vec<char> = trimmed.chars().collect();
        let mut out = String::with_capacity(trimmed.len());
        for (i, &c) in chars.iter().enumerate() {
            if c == ' ' || c == '\t' || c == '\u{3000}' {
                let prev = out.chars().last().unwrap_or(' ');
                let next = chars[i + 1..].iter().copied().find(|&x| x != ' ' && x != '\t').unwrap_or(' ');
                // 汉字 / 全角标点之间的空格去掉，英文单词之间保留
                if is_cjk(prev) && is_cjk(next) {
                    continue;
                }
                if !out.ends_with(' ') {
                    out.push(' ');
                }
            } else {
                out.push(c);
            }
        }
        let cleaned = out.trim().to_string();
        if !cleaned.is_empty() {
            lines.push(cleaned);
        }
    }
    lines.join("\n")
}

/// 对 data URL 图片执行系统 OCR，返回识别出的文字（可能为空字符串 = 图中没有文字）。
pub fn recognize_data_url(data_url: &str, _name_hint: &str) -> Result<String, String> {
    let (mime, bytes) = decode_data_url(data_url)?;
    if bytes.is_empty() {
        return Err("图片内容为空".into());
    }
    if bytes.len() > MAX_OCR_BYTES {
        return Err("图片太大（超过 24 MB），请压缩后再试".into());
    }
    let ext = image_ext(&mime, &bytes)?;
    recognize_bytes(&bytes, ext)
}

#[cfg(windows)]
fn recognize_bytes(bytes: &[u8], ext: &str) -> Result<String, String> {
    use windows::core::HSTRING;
    use windows::Graphics::Imaging::BitmapDecoder;
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::{FileAccessMode, StorageFile};
    use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};

    // Windows.Media.Ocr 需要一个 StorageFile 路径：写入临时文件，识别结束立即删除
    let mut tmp = std::env::temp_dir();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    tmp.push(format!("inknote-ocr-{}-{}.{}", std::process::id(), stamp, ext));
    std::fs::write(&tmp, bytes).map_err(|e| format!("写入临时图片失败: {e}"))?;

    let path = tmp.clone();
    let handle = std::thread::spawn(move || -> Result<String, String> {
        // OCR 是异步 WinRT 调用，放在独立线程里阻塞等待，避免卡住界面线程
        let mut com_ok = false;
        unsafe {
            let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
            com_ok = hr.is_ok();
        }
        let out = (|| -> Result<String, String> {
            // 异步 WinRT 调用：join() 阻塞等待结果
            let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path.to_string_lossy().to_string()))
                .map_err(|e| format!("打开图片失败: {e}"))?
                .join()
                .map_err(|e| format!("打开图片失败: {e}"))?;
            let stream = file
                .OpenAsync(FileAccessMode::Read)
                .map_err(|e| format!("读取图片失败: {e}"))?
                .join()
                .map_err(|e| format!("读取图片失败: {e}"))?;
            let decoder = BitmapDecoder::CreateAsync(&stream)
                .map_err(|e| format!("解码图片失败: {e}"))?
                .join()
                .map_err(|e| format!("图片无法解码（文件可能已损坏或格式不受支持）: {e}"))?;
            let bitmap = decoder
                .GetSoftwareBitmapAsync()
                .map_err(|e| format!("转换图片失败: {e}"))?
                .join()
                .map_err(|e| format!("转换图片失败: {e}"))?;

            let engine = create_engine()?;
            let result = engine
                .RecognizeAsync(&bitmap)
                .map_err(|e| format!("OCR 调用失败: {e}"))?
                .join()
                .map_err(|e| format!("OCR 识别失败: {e}"))?;
            let lines = result.Lines().map_err(|e| format!("读取识别结果失败: {e}"))?;
            let count = lines.Size().map_err(|e| format!("读取识别结果失败: {e}"))?;
            let mut out: Vec<String> = Vec::new();
            for i in 0..count {
                let line = lines.GetAt(i).map_err(|e| format!("读取识别结果失败: {e}"))?;
                let text = line.Text().map_err(|e| format!("读取识别结果失败: {e}"))?;
                out.push(text.to_string());
            }
            if std::env::var("INKNOTE_OCR_DEBUG").is_ok() {
                eprintln!("[ocr] lines={count} raw={out:?}");
            }
            Ok(out.join("\n"))
        })();
        if com_ok {
            unsafe { CoUninitialize() };
        }
        out
    });

    let result = handle.join().map_err(|_| "OCR 线程异常退出".to_string())?;
    let _ = std::fs::remove_file(&tmp);
    let text = result?;
    Ok(tidy_ocr_text(&text))
}

#[cfg(windows)]
fn create_engine() -> Result<windows::Media::Ocr::OcrEngine, String> {
    use windows::core::HSTRING;
    use windows::Globalization::Language;
    use windows::Media::Ocr::OcrEngine;

    if let Ok(engine) = OcrEngine::TryCreateFromUserProfileLanguages() {
        return Ok(engine);
    }
    // 用户配置语言里没有可用 OCR：依次尝试常见语言标签
    for tag in ["zh-Hans-CN", "zh-Hans", "zh-CN", "en-US", "en-GB", "ja-JP"] {
        let Ok(lang) = Language::CreateLanguage(&HSTRING::from(tag)) else { continue };
        let supported = OcrEngine::IsLanguageSupported(&lang).unwrap_or(false);
        if supported {
            if let Ok(engine) = OcrEngine::TryCreateFromLanguage(&lang) {
                return Ok(engine);
            }
        }
    }
    Err("系统没有可用的 OCR 语言包。请打开 Windows 设置 → 时间和语言 → 语言和区域，\n为「中文(简体)」或 English 添加「光学字符识别(OCR)」组件后再试；\n也可以改用设置里配置的「AI 识别（截图分析）」。".into())
}

#[cfg(not(windows))]
fn recognize_bytes(_bytes: &[u8], _ext: &str) -> Result<String, String> {
    Err("系统 OCR 目前仅支持 Windows 桌面版；其他平台请使用「AI 识别（截图分析）」".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_data_url_handles_base64_png() {
        let bytes = [0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3];
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        let url = format!("data:image/png;base64,{b64}");
        let (mime, out) = decode_data_url(&url).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(out, bytes);
        assert!(decode_data_url("not-a-data-url").is_err());
    }

    #[test]
    fn image_ext_uses_magic_and_rejects_webp() {
        assert_eq!(image_ext("image/png", &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]).unwrap(), "png");
        assert_eq!(image_ext("image/jpeg", &[0xFF, 0xD8, 0xFF, 0xE0]).unwrap(), "jpg");
        assert_eq!(image_ext("", b"BMxxxx").unwrap(), "bmp");
        assert!(image_ext("image/webp", b"RIFF1234WEBPVP8 ").is_err());
        assert!(image_ext("text/plain", b"hello").is_err());
    }

    #[test]
    fn tidy_ocr_removes_spaces_between_cjk_but_keeps_english() {
        let raw = "  墨云 笔记 是 一款 笔记 软件 \r\n\r\nHello world  from  InkNote  \n 第一行，\n 第二行  \n";
        let out = tidy_ocr_text(raw);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "墨云笔记是一款笔记软件");
        assert_eq!(lines[1], "Hello world from InkNote");
        assert_eq!(lines[2], "第一行，");
        assert_eq!(lines[3], "第二行");
        assert_eq!(tidy_ocr_text("  \n\n "), "");
    }

    /// 真机 OCR 冒烟：需要 Windows 已安装英文 OCR 语言包；默认忽略，验证时手动运行：
    ///   cargo test --lib ocr_live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn ocr_live_smoke() {
        let png = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/ocr-sample.png"));
        let url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        );
        let text = recognize_data_url(&url, "ocr-sample.png").expect("system OCR failed");
        println!("OCR text: {text}");
        let flat: String = text.chars().filter(|c| !c.is_whitespace()).collect::<String>().to_lowercase();
        assert!(flat.contains("inknote"), "unexpected OCR text: {text}");
        assert!(flat.contains("2026") && text.lines().count() >= 2, "unexpected OCR text: {text}");
    }
}
