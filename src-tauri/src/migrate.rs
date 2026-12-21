//! 笔记仓库迁移：Obsidian 仓库文件夹 / Notion 导出 ZIP 导入；Obsidian 兼容仓库 ZIP 导出。
//!
//! 只做本地文件读取与打包：Markdown 内容原样返回给前端转换，图片作为附件 base64 返回；
//! 导出时把附件从应用附件库复制进 ZIP 的 `attachments/`。

use base64::Engine;
use serde::Serialize;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

const MAX_FILES: usize = 2000;
const MAX_MD_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ASSETS: usize = 300;
const MAX_ASSET_BYTES: u64 = 6 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES: u64 = 60 * 1024 * 1024;
const MAX_DEPTH: usize = 8;

#[derive(Serialize)]
pub struct VaultFile {
    /// 相对仓库根目录的路径（正斜杠）
    pub path: String,
    pub name: String,
    pub content: String,
}

#[derive(Serialize)]
pub struct VaultAsset {
    pub path: String,
    pub name: String,
    pub b64: String,
    pub mime: String,
}

#[derive(Serialize, Default)]
pub struct VaultImport {
    pub files: Vec<VaultFile>,
    pub assets: Vec<VaultAsset>,
    pub skipped: usize,
    pub truncated: bool,
}

#[derive(serde::Deserialize)]
pub struct ExportFile {
    pub path: String,
    pub content: String,
}

fn ext_of(p: &Path) -> String {
    p.extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default()
}

fn is_md_ext(ext: &str) -> bool {
    matches!(ext, "md" | "markdown" | "mdown" | "txt")
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        _ => None,
    }
}

fn read_text_lossy(path: &Path) -> Result<String, String> {
    let f = File::open(path).map_err(|e| format!("读取失败 {}: {e}", path.display()))?;
    let mut buf = Vec::new();
    Read::take(f, MAX_MD_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取失败 {}: {e}", path.display()))?;
    if buf.len() as u64 > MAX_MD_BYTES {
        buf.truncate(MAX_MD_BYTES as usize);
    }
    let text = crate::tables::decode_text(&buf);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

fn push_md(files: &mut Vec<VaultFile>, rel: &str, name: &str, content: String) {
    if files.len() >= MAX_FILES {
        return;
    }
    files.push(VaultFile {
        path: rel.to_string(),
        name: name.to_string(),
        content,
    });
}

/// 导入 Obsidian 仓库（或任意 Markdown 文件夹）。跳过隐藏目录与 .obsidian / node_modules 等。
pub fn import_folder(root: &str) -> Result<VaultImport, String> {
    let root_path = PathBuf::from(root.trim());
    if !root_path.is_dir() {
        return Err("请选择一个文件夹（Obsidian 仓库根目录）".into());
    }
    let mut out = VaultImport::default();
    let mut total_asset_bytes: u64 = 0;
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root_path.clone(), String::new(), 0)];
    let mut entries: Vec<(String, String, String)> = Vec::new(); // rel, name, content
    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            out.truncated = true;
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut items: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
        items.sort();
        for p in items {
            let fname = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
            if fname.starts_with('.') {
                continue; // .obsidian / .trash / .git / 隐藏文件
            }
            let Ok(ft) = std::fs::symlink_metadata(&p) else { continue };
            if ft.file_type().is_symlink() {
                out.skipped += 1;
                continue;
            }
            let rel = if prefix.is_empty() { fname.clone() } else { format!("{prefix}/{fname}") };
            if ft.is_dir() {
                if matches!(fname.as_str(), "node_modules" | "__MACOSX" | "$RECYCLE.BIN") {
                    out.skipped += 1;
                    continue;
                }
                stack.push((p, rel, depth + 1));
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let ext = ext_of(&p);
            if is_md_ext(&ext) {
                match read_text_lossy(&p) {
                    Ok(text) => {
                        let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| fname.clone());
                        entries.push((rel, stem, text));
                    }
                    Err(_) => out.skipped += 1,
                }
            } else if let Some(mime) = image_mime(&ext) {
                if out.assets.len() >= MAX_ASSETS || ft.len() > MAX_ASSET_BYTES || total_asset_bytes + ft.len() > MAX_TOTAL_ASSET_BYTES {
                    out.skipped += 1;
                    out.truncated = true;
                    continue;
                }
                if let Ok(bytes) = std::fs::read(&p) {
                    total_asset_bytes += bytes.len() as u64;
                    out.assets.push(VaultAsset {
                        path: rel,
                        name: fname,
                        b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                        mime: mime.to_string(),
                    });
                }
            }
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (rel, stem, content) in entries {
        push_md(&mut out.files, &rel, &stem, content);
    }
    if out.files.len() >= MAX_FILES {
        out.truncated = true;
    }
    Ok(out)
}

/// 导入 Notion 导出的 ZIP（Markdown 页面 + 同目录图片）。忽略 CSV 数据库与 __MACOSX。
pub fn import_zip(path: &str) -> Result<VaultImport, String> {
    let f = File::open(path.trim()).map_err(|e| format!("打开 ZIP 失败: {e}"))?;
    let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("不是有效的 ZIP 文件: {e}"))?;
    let mut out = VaultImport::default();
    let mut entries: Vec<(String, String, String)> = Vec::new();
    let mut total_asset_bytes: u64 = 0;
    for i in 0..zip.len() {
        let Ok(mut entry) = zip.by_index(i) else { continue };
        if entry.is_dir() {
            continue;
        }
        let raw_name = entry.name().replace('\\', "/");
        let rel = raw_name.trim_start_matches("./").to_string();
        if rel.is_empty() || rel.starts_with("__MACOSX/") || rel.split('/').any(|seg| seg.starts_with('.')) {
            continue;
        }
        let p = Path::new(&rel);
        let ext = ext_of(p);
        let fname = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if is_md_ext(&ext) {
            if out.files.len() + entries.len() >= MAX_FILES {
                out.truncated = true;
                continue;
            }
            if entry.size() > MAX_MD_BYTES {
                out.skipped += 1;
                out.truncated = true;
                continue;
            }
            let mut buf = Vec::new();
            if entry.read_to_end(&mut buf).is_ok() {
                let text = crate::tables::decode_text(&buf);
                let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| fname.clone());
                entries.push((rel, stem, text.trim_start_matches('\u{feff}').to_string()));
            }
        } else if let Some(mime) = image_mime(&ext) {
            if out.assets.len() >= MAX_ASSETS || entry.size() > MAX_ASSET_BYTES || total_asset_bytes + entry.size() > MAX_TOTAL_ASSET_BYTES {
                out.skipped += 1;
                out.truncated = true;
                continue;
            }
            let mut buf = Vec::new();
            if entry.read_to_end(&mut buf).is_ok() {
                total_asset_bytes += buf.len() as u64;
                out.assets.push(VaultAsset {
                    path: rel.clone(),
                    name: fname,
                    b64: base64::engine::general_purpose::STANDARD.encode(&buf),
                    mime: mime.to_string(),
                });
            }
        } else if ext == "csv" || ext == "html" || ext == "htm" {
            // Notion 数据库 CSV / 导出页 HTML 暂不自动导入
            out.skipped += 1;
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (rel, stem, content) in entries {
        push_md(&mut out.files, &rel, &stem, content);
    }
    Ok(out)
}

fn safe_rel_path(p: &str) -> Option<String> {
    let normalized = p.replace('\\', "/");
    if normalized.split('/').any(|s| s == "..") {
        return None;
    }
    let cleaned: Vec<&str> = normalized
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if cleaned.is_empty() {
        return None;
    }
    let joined = cleaned.join("/");
    // 仅允许安全字符，避免奇怪路径
    if joined.len() > 240 || joined.chars().any(|c| c == '\0') {
        return None;
    }
    Some(joined)
}

fn safe_asset_name(name: &str) -> Option<String> {
    let raw = name.trim();
    if raw.contains('/') || raw.contains('\\') || raw.contains("..") {
        return None;
    }
    let base = raw;
    if base.is_empty() || base.starts_with('.') {
        return None;
    }
    if base.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        Some(base.to_string())
    } else {
        None
    }
}

/// 导出 Obsidian 兼容仓库 ZIP：`<files[].path>` + 从附件库复制 `attachments/<asset>`。
pub fn export_zip(dir: &Path, dest: &str, files: &[ExportFile], assets: &[String]) -> Result<usize, String> {
    if let Some(parent) = Path::new(dest).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let f = File::create(dest).map_err(|e| format!("创建 ZIP 失败: {e}"))?;
    let mut zw = zip::ZipWriter::new(f);
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let mut written = 0usize;
    for ef in files {
        let Some(path) = safe_rel_path(&ef.path) else { continue };
        zw.start_file(path, opts).map_err(|e| format!("写入 ZIP 条目失败: {e}"))?;
        zw.write_all(ef.content.as_bytes()).map_err(|e| format!("写入 ZIP 内容失败: {e}"))?;
        written += 1;
    }
    let mut used = std::collections::HashSet::new();
    for a in assets {
        let Some(name) = safe_asset_name(a) else { continue };
        if !used.insert(name.clone()) {
            continue;
        }
        let src = dir.join("assets").join(&name);
        let Ok(bytes) = std::fs::read(&src) else { continue };
        zw.start_file(format!("attachments/{name}"), opts)
            .map_err(|e| format!("写入 ZIP 附件失败: {e}"))?;
        zw.write_all(&bytes).map_err(|e| format!("写入 ZIP 附件内容失败: {e}"))?;
        written += 1;
    }
    zw.finish().map_err(|e| format!("完成 ZIP 失败: {e}"))?;
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    fn tmp_dir(tag: &str) -> PathBuf {
        let mut p = std::env::temp_dir();
        p.push(format!("inknote-migrate-{}-{}-{}", tag, std::process::id(), chrono::Local::now().timestamp_millis()));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn import_folder_reads_markdown_and_images_skips_hidden() {
        let root = tmp_dir("folder");
        std::fs::create_dir_all(root.join("项目笔记/子目录")).unwrap();
        std::fs::create_dir_all(root.join(".obsidian")).unwrap();
        std::fs::create_dir_all(root.join("attachments")).unwrap();
        std::fs::write(root.join("首页.md"), "# 首页\n\n链接到 [[项目笔记/计划]]").unwrap();
        std::fs::write(root.join("项目笔记/计划.md"), "# 计划\n\n- [ ] 完成迁移").unwrap();
        std::fs::write(root.join("项目笔记/子目录/细节.markdown"), "细节内容").unwrap();
        std::fs::write(root.join(".obsidian/app.json"), "{}").unwrap();
        std::fs::write(root.join("attachments/pic.png"), [0x89u8, b'P', b'N', b'G', 1, 2, 3]).unwrap();

        let out = import_folder(root.to_str().unwrap()).unwrap();
        assert_eq!(out.files.len(), 3);
        assert!(out.files.iter().any(|f| f.path == "首页.md" && f.name == "首页" && f.content.contains("[[项目笔记/计划]]")));
        assert!(out.files.iter().any(|f| f.name == "细节" && f.content == "细节内容"));
        assert!(out.files.iter().all(|f| !f.path.contains(".obsidian")));
        assert_eq!(out.assets.len(), 1);
        assert_eq!(out.assets[0].name, "pic.png");
        assert_eq!(out.assets[0].mime, "image/png");
        assert!(!out.assets[0].b64.is_empty());
        assert!(import_folder("z:/definitely/not/here").is_err());
        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn import_notion_zip_and_export_zip_roundtrip() {
        let root = tmp_dir("zip");
        let zip_in = root.join("notion.zip");
        {
            let f = File::create(&zip_in).unwrap();
            let mut zw = zip::ZipWriter::new(f);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("Notes/My Page abcdef0123456789abcdef0123456789.md", opts).unwrap();
            zw.write_all("# My Page\n\n正文 `<b>`".as_bytes()).unwrap();
            zw.start_file("Notes/My Page abcdef0123456789abcdef0123456789/图片 name.png", opts).unwrap();
            zw.write_all(&[0x89u8, b'P', b'N', b'G', 9, 9]).unwrap();
            zw.start_file("Notes/Database.csv", opts).unwrap();
            zw.write_all(b"a,b\n1,2").unwrap();
            zw.start_file("__MACOSX/._junk.md", opts).unwrap();
            zw.write_all(b"junk").unwrap();
            zw.finish().unwrap();
        }
        let im = import_zip(zip_in.to_str().unwrap()).unwrap();
        assert_eq!(im.files.len(), 1);
        assert!(im.files[0].path.contains("My Page"));
        assert!(im.files[0].content.contains("<b>"));
        assert_eq!(im.assets.len(), 1);
        assert_eq!(im.assets[0].name, "图片 name.png");
        assert_eq!(im.skipped, 1); // CSV
        assert!(import_zip("z:/nope.zip").is_err());

        // 导出：附件库 + 文件写进 ZIP
        let app_dir = tmp_dir("app");
        std::fs::create_dir_all(app_dir.join("assets")).unwrap();
        std::fs::write(app_dir.join("assets/abc.png"), [0x89u8, b'P', b'N', b'G', 7]).unwrap();
        let out_zip = root.join("vault.zip");
        let files = vec![
            ExportFile { path: "我的笔记本/分区/页面一.md".into(), content: "# 页面一\n\n![](attachments/abc.png)".into() },
            ExportFile { path: "../evil.md".into(), content: "bad".into() },
        ];
        let n = export_zip(&app_dir, out_zip.to_str().unwrap(), &files, &["abc.png".into(), "../secret.txt".into(), "missing.png".into()]).unwrap();
        assert_eq!(n, 2); // 1 md + 1 asset，越界文件名/缺失附件被跳过
        let mut za = zip::ZipArchive::new(File::open(&out_zip).unwrap()).unwrap();
        let names: Vec<String> = (0..za.len()).map(|i| za.by_index(i).unwrap().name().to_string()).collect();
        assert!(names.contains(&"我的笔记本/分区/页面一.md".to_string()));
        assert!(names.contains(&"attachments/abc.png".to_string()));
        assert!(!names.iter().any(|x| x.contains("evil") || x.contains("secret")));
        let mut got = Vec::new();
        za.by_index(za.index_for_name("attachments/abc.png").unwrap()).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got, vec![0x89u8, b'P', b'N', b'G', 7]);
        std::fs::remove_dir_all(&root).ok();
        std::fs::remove_dir_all(&app_dir).ok();
    }
}
