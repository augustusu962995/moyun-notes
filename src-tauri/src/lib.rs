//! 墨云笔记 InkNote —— Rust 后端
//!
//! 职责边界（前端只负责渲染与交互）：
//!  * 工作区与数据持久化（原子写入 + 自动备份）
//!  * 本地表格文件解析（xlsx / xls / ods / csv / tsv，含 GBK 编码兜底）
//!  * 附件资源入库（按内容哈希去重）
//!  * 页面历史版本
//!  * 导入导出所需的文件读写

pub mod cos;
pub mod webdav;
pub mod apk_install;
pub mod recorder;
mod clip;
mod docx;
mod migrate;
mod ocr;
mod onenote;
mod updater;
mod e2ee;
mod secrets;
mod store;
mod tables;
mod system_ext;

use base64::Engine;
use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use recorder::RecorderExt;

#[derive(Serialize)]
pub struct WorkspaceInfo {
    pub dir: String,
    pub data_file: String,
    pub asset_dir: String,
}

pub(crate) fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位应用数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    Ok(dir)
}

#[tauri::command]
fn ws_info(app: AppHandle) -> Result<WorkspaceInfo, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    Ok(WorkspaceInfo {
        data_file: dir.join("inknote.json").to_string_lossy().to_string(),
        asset_dir: dir.join("assets").to_string_lossy().to_string(),
        dir: dir.to_string_lossy().to_string(),
    })
}

#[tauri::command]
fn load_db(app: AppHandle) -> Result<String, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    store::load(&dir)
}

#[tauri::command]
fn recover_db(app: AppHandle, token: Option<String>) -> Result<store::disk::Recovery, String> {
    store::disk::recover(&data_dir(&app)?, token.as_deref())
}

#[tauri::command]
async fn save_db(app: AppHandle, json: String, sync_pull: Option<bool>) -> Result<serde_json::Value, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    // 校验与密钥摘除共用同一次解析；不含密钥字段时直接写原始 JSON（大文件保存不再重复 parse/stringify）
    let mut v: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("数据格式非法: {e}"))?;
    store::save_parsed(&dir, &mut v, Some(&json), sync_pull.unwrap_or(false))?;
    Ok(serde_json::json!({ "saved_at": chrono::Local::now().timestamp_millis() }))
}

#[derive(serde::Deserialize)]
struct MirrorFile {
    path: String,
    content: String,
}

/// 把前端生成的 Markdown 可读镜像写入 `<app_data>/mirror/vault/`（原子替换）。
/// 即使以后不再使用本软件，用户也能直接用任意文本编辑器打开这些 .md 文件。
#[tauri::command]
async fn write_mirror(app: AppHandle, files: Vec<MirrorFile>) -> Result<usize, String> {
    let dir = data_dir(&app)?;
    let items: Vec<(String, String)> = files
        .into_iter()
        .map(|f| (f.path, f.content))
        .collect();
    store::write_mirror(&dir, &items)
}

/// 增量镜像（只写改动页面的文件，不重建整个 vault）
#[tauri::command]
async fn write_mirror_patch(app: AppHandle, files: Vec<MirrorFile>) -> Result<usize, String> {
    let dir = data_dir(&app)?;
    let items: Vec<(String, String)> = files
        .into_iter()
        .map(|f| (f.path, f.content))
        .collect();
    store::write_mirror_patch(&dir, &items)
}

#[tauri::command]
fn import_table(path: String) -> Result<tables::TableImport, String> {
    tables::import(Path::new(&path))
}

#[tauri::command]
fn import_table_bytes(name: String, b64: String) -> Result<tables::TableImport, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("文件解码失败: {e}"))?;
    tables::import_from_bytes(&name, bytes)
}

#[tauri::command]
fn parse_table_text(text: String) -> Vec<Vec<String>> {
    tables::parse_delimited(&text)
}

#[derive(serde::Deserialize)]
struct XlsxSheet {
    name: String,
    rows: Vec<Vec<String>>,
}

#[tauri::command]
fn export_xlsx(path: String, sheets: Vec<XlsxSheet>) -> Result<(), String> {
    use rust_xlsxwriter::{Format, Workbook};
    let mut wb = Workbook::new();
    let head = Format::new()
        .set_bold()
        .set_background_color("#E8F1EE")
        .set_border(rust_xlsxwriter::FormatBorder::Thin);
    for s in sheets {
        let ws = wb.add_worksheet();
        ws.set_name(&s.name).map_err(|e| format!("工作表命名失败: {e}"))?;
        for (r, row) in s.rows.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                if v.is_empty() {
                    continue;
                }
                let (r, c) = (r as u32, c as u16);
                let num = v.trim().parse::<f64>();
                match num {
                    Ok(n) if r > 0 => {
                        ws.write_number(r, c, n).map_err(|e| format!("写入失败: {e}"))?;
                    }
                    _ => {
                        if r == 0 {
                            ws.write_string_with_format(r, c, v, &head)
                                .map_err(|e| format!("写入失败: {e}"))?;
                        } else {
                            ws.write_string(r, c, v).map_err(|e| format!("写入失败: {e}"))?;
                        }
                    }
                }
            }
        }
        let widest = s.rows.first().map(|r| r.len()).unwrap_or(0).min(12) as u16;
        for c in 0..widest {
            ws.set_column_width(c, 14).map_err(|e| format!("设置列宽失败: {e}"))?;
        }
    }
    wb.save(&path).map_err(|e| format!("导出 Excel 失败: {e}"))
}




fn sanitize_file_name(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | ' ' | '(' | ')') {
                c
            } else {
                '_'
            }
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// 把内嵌的表格原件复制到一个以原文件名命名的位置，供 Excel/WPS 打开
#[tauri::command]
fn prepare_external(app: AppHandle, block_id: String, asset: String, name: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let src = store::asset_path(&dir, &asset)?;
    if !src.exists() {
        return Err("找不到这张表的内嵌原件".into());
    }
    let safe_id: String = block_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let out_dir = dir.join("external").join(if safe_id.is_empty() { "t".into() } else { safe_id })
        .join(&store::content_hash(asset.as_bytes())[..16]);
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建目录失败: {e}"))?;
    let fname = sanitize_file_name(&name);
    let fname = if fname.is_empty() { "table.xlsx".to_string() } else { fname };
    let dest = out_dir.join(fname);
    if !dest.exists() {
        std::fs::copy(&src, &dest).map_err(|e| format!("复制文件失败: {e}"))?;
    }
    Ok(dest.to_string_lossy().to_string())
}

/// 从指定路径（比如用户桌面的原件）复制一份到 external，供外部程序打开
#[tauri::command]
fn prepare_external_from(_app: AppHandle, block_id: String, src: String, name: String, dir: String) -> Result<String, String> {
    let out_dir = std::path::Path::new(&dir).join("external").join({
        let safe: String = block_id.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
        if safe.is_empty() { "t".to_string() } else { safe }
    });
    std::fs::create_dir_all(&out_dir).map_err(|e| format!("创建目录失败: {e}"))?;
    let fname = sanitize_file_name(&name);
    let fname = if fname.is_empty() { "table.xlsx".to_string() } else { fname };
    let dest = out_dir.join(fname);
    if !dest.exists() {
        std::fs::copy(&src, &dest).map_err(|e| format!("复制文件失败: {e}"))?;
    }
    Ok(dest.to_string_lossy().to_string())
}

/// 外部编辑产生新附件，其他页面和历史版本继续引用原件。
#[tauri::command]
fn copy_into_asset(app: AppHandle, asset: String, from: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let original = store::asset_path(&dir, &asset)?;
    let ext = original.extension().and_then(|e| e.to_str()).unwrap_or("");
    let bytes = std::fs::read(&from).map_err(|e| format!("读取编辑副本失败：{e}"))?;
    if bytes.is_empty() { return Err("编辑副本为空，已保留原附件".into()); }
    store::put_asset(&dir, &bytes, ext)
}

#[tauri::command]
fn asset_path(app: AppHandle, asset: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let path = store::asset_path(&dir, &asset)?;
    if !path.exists() {
        return Err(format!("找不到内嵌文件：{asset}"));
    }
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn file_mtime(path: String) -> Result<i64, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("读取文件信息失败: {e}"))?;
    let t = meta.modified().map_err(|e| format!("读取修改时间失败: {e}"))?;
    let ms = t
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Ok(ms)
}

/// 用系统默认程序（Excel / WPS）打开文件
#[tauri::command]
fn open_external(app: AppHandle, path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err(format!("文件不存在：{path}"));
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // start 走的是 ShellExecute，WPS / Office 的启动器都认
        let r = std::process::Command::new("cmd")
            .args(["/C", "start", "", &path])
            .creation_flags(0x08000000)
            .spawn();
        if r.is_ok() {
            return Ok(());
        }
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("打开失败（可能没有装 Excel/WPS）: {e}"))
}

/// 把表格块导出成临时 xlsx（用于没有原始文件的表格）
#[tauri::command]
fn table_to_temp(app: AppHandle, block_id: String, name: String, sheets: Vec<XlsxSheet>) -> Result<String, String> {
    let dir = data_dir(&app)?.join("external");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
    let safe: String = name
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .collect();
    let safe = if safe.trim().is_empty() { "table.xlsx".to_string() } else { safe };
    let path = dir.join(format!("{}-{}.xlsx", block_id, safe.trim_end_matches(".xlsx")));
    write_xlsx(&path, &sheets)?;
    Ok(path.to_string_lossy().to_string())
}

fn write_xlsx(path: &std::path::Path, sheets: &[XlsxSheet]) -> Result<(), String> {
    use rust_xlsxwriter::{Format, FormatBorder, Workbook};
    let mut wb = Workbook::new();
    let head = Format::new()
        .set_bold()
        .set_background_color("#E8F1EE")
        .set_border(FormatBorder::Thin);
    for s in sheets {
        let ws = wb.add_worksheet();
        let name = if s.name.trim().is_empty() { "Sheet1".to_string() } else { s.name.clone() };
        ws.set_name(&name).map_err(|e| format!("工作表命名失败: {e}"))?;
        for (r, row) in s.rows.iter().enumerate() {
            for (c, v) in row.iter().enumerate() {
                if v.is_empty() {
                    continue;
                }
                let (r, c) = (r as u32, c as u16);
                match v.trim().parse::<f64>() {
                    Ok(n) if r > 0 => {
                        ws.write_number(r, c, n).map_err(|e| format!("写入失败: {e}"))?;
                    }
                    _ => {
                        if r == 0 {
                            ws.write_string_with_format(r, c, v, &head).map_err(|e| format!("写入失败: {e}"))?;
                        } else {
                            ws.write_string(r, c, v).map_err(|e| format!("写入失败: {e}"))?;
                        }
                    }
                }
            }
        }
    }
    wb.save(path).map_err(|e| format!("导出临时文件失败: {e}"))
}

#[derive(serde::Deserialize)]
struct CellEdit {
    r: u32,
    c: u32,
    v: String,
}

/// 把表格块里改过的单元格写回源文件（先备份，再写临时文件替换）
#[tauri::command]
fn sync_sheet(path: String, sheet: String, edits: Vec<CellEdit>) -> Result<String, String> {
    let src = std::path::Path::new(&path);
    if !src.exists() {
        return Err(format!("源文件不存在：{path}"));
    }
    if edits.is_empty() {
        return Ok(String::new());
    }
    let backup = src.with_file_name(format!(
        "{}.inknote-{}.bak",
        src.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "backup".into()),
        chrono::Local::now().format("%Y%m%d-%H%M%S")
    ));
    std::fs::copy(src, &backup).map_err(|e| format!("备份源文件失败: {e}"))?;

    let mut book = umya_spreadsheet::reader::xlsx::read(src)
        .map_err(|e| format!("打开源文件失败: {e}"))?;
    let ws = book
        .get_sheet_by_name_mut(&sheet)
        .map_err(|e| format!("找不到工作表 {sheet}: {e}"))?;
    for e in &edits {
        let cell = ws.get_cell_mut((e.c + 1, e.r + 1));
        if e.v.trim_start().starts_with('=') {
            cell.set_value(e.v.clone());
        } else if let Ok(n) = e.v.trim().replace(',', "").parse::<f64>() {
            cell.set_value_number(n);
        } else {
            cell.set_value_string(e.v.clone());
        }
    }
    let tmp = src.with_extension("inknote-tmp.xlsx");
    umya_spreadsheet::writer::xlsx::write(&book, &tmp).map_err(|e| format!("写入临时文件失败: {e}"))?;
    // 就地覆盖，避免 remove+rename 在文件被占用时把原文件弄丢
    match std::fs::copy(&tmp, src) {
        Ok(_) => {
            let _ = std::fs::remove_file(&tmp);
            Ok(backup.to_string_lossy().to_string())
        }
        Err(e) => {
            let alt = src.with_file_name(format!(
                "{}.已同步.xlsx",
                src.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "表格".into())
            ));
            let _ = std::fs::copy(&tmp, &alt);
            let _ = std::fs::remove_file(&tmp);
            Err(format!(
                "源文件正被其他程序占用（{}）。已把改好的版本另存为：{}",
                e,
                alt.to_string_lossy()
            ))
        }
    }
}

#[derive(Serialize)]
pub struct AssetMeta {
    pub asset: String,
    pub name: String,
    pub size: u64,
    pub mime: String,
    pub data_url: String,
}

#[tauri::command]
fn import_asset(app: AppHandle, path: String) -> Result<AssetMeta, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    let src = Path::new(&path);
    let bytes = std::fs::read(src).map_err(|e| format!("读取文件失败: {e}"))?;
    let name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "未命名".into());
    let ext = src
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let asset = store::put_asset(&dir, &bytes, &ext)?;
    let mime = mime_of(&ext);
    let data_url = if mime.starts_with("image/") || mime.starts_with("audio/") || mime.starts_with("video/") {
        format!("data:{};base64,{}", mime, base64::engine::general_purpose::STANDARD.encode(&bytes))
    } else {
        String::new()
    };
    Ok(AssetMeta {
        asset,
        name,
        size: bytes.len() as u64,
        mime,
        data_url,
    })
}

/// 粘贴板里的位图（截图 / 复制图片）直接入库
#[tauri::command]
fn import_asset_bytes(app: AppHandle, name: String, b64: String) -> Result<AssetMeta, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let ext = Path::new(&name)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| "png".into());
    let asset = store::put_asset(&dir, &bytes, &ext)?;
    let mime = mime_of(&ext);
    Ok(AssetMeta {
        data_url: format!(
            "data:{};base64,{}",
            mime,
            base64::engine::general_purpose::STANDARD.encode(&bytes)
        ),
        asset,
        name,
        size: bytes.len() as u64,
        mime,
    })
}

#[tauri::command]
fn asset_data(app: AppHandle, asset: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    let path = store::asset_path(&dir, &asset)?;
    let bytes = std::fs::read(&path).map_err(|e| format!("附件读取失败: {e}"))?;
    let ext = path
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    Ok(format!(
        "data:{};base64,{}",
        mime_of(&ext),
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

#[tauri::command]
async fn save_version(app: AppHandle, page_id: String, json: String) -> Result<(), String> {
    let dir = data_dir(&app)?;
    store::save_version(&dir, &page_id, &json)
}

/// 写入内容寻址资产（base64），返回资产文件名（不把大 data URL 再传回前端）
#[tauri::command]
fn store_asset_b64(app: AppHandle, name: String, b64: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    let ext = Path::new(&name)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| "png".into());
    store::put_asset(&dir, &bytes, &ext)
}

#[tauri::command]
fn list_versions(app: AppHandle, page_id: String) -> Result<Vec<store::VersionMeta>, String> {
    let dir = data_dir(&app)?;
    store::list_versions(&dir, &page_id)
}

#[tauri::command]
fn read_version(app: AppHandle, page_id: String, ts: String) -> Result<String, String> {
    let dir = data_dir(&app)?;
    store::read_version(&dir, &page_id, &ts)
}

#[tauri::command]
fn write_text_file(path: String, content: String) -> Result<(), String> {
    if let Some(parent) = Path::new(&path).parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    std::fs::write(&path, content).map_err(|e| format!("写入失败: {e}"))
}

#[derive(serde::Deserialize)]
struct SyncCfg {
    bucket: String,
    region: String,
    id: String,
    key: String,
    /// 端到端加密同步密码（空 = 明文同步；由前端从系统凭据库回填）
    #[serde(default)]
    passphrase: String,
}

fn to_cos_cfg(c: &SyncCfg) -> cos::CosCfg {
    cos::CosCfg {
        bucket: c.bucket.trim().to_string(),
        region: c.region.trim().to_string(),
        secret_id: c.id.trim().to_string(),
        secret_key: c.key.trim().to_string(),
    }
}

#[tauri::command]
fn cos_test(cfg: SyncCfg) -> Result<String, String> {
    cos::test_config(&to_cos_cfg(&cfg))
}

#[tauri::command]
fn cos_push(dir: String, cfg: SyncCfg, device: String, rev: i64, since: i64, base_hash: String) -> Result<cos::PushReport, String> {
    cos::push_workspace(&to_cos_cfg(&cfg), std::path::Path::new(&dir), device, rev, since, &base_hash, &cfg.passphrase)
}

#[tauri::command]
fn cos_check(cfg: SyncCfg) -> Result<Option<cos::Manifest>, String> {
    cos::check_remote(&to_cos_cfg(&cfg))
}

#[tauri::command]
fn cos_pull(dir: String, cfg: SyncCfg, rev: i64, assets: Vec<String>, updated_at: i64) -> Result<cos::PullReport, String> {
    let c = to_cos_cfg(&cfg);
    // 以云端真实 manifest 为准（带内容哈希 + 最新附件列表）：
    // 以前这里把 hash 写成空串，PullReport.hash 永远为空 → 前端 baseHash 无法回填 →
    // pullCheck 每次启动都判定"云端被别设备改过" → 拉取 → reload → 死循环（手机表现为无限跳回欢迎页）。
    let m = match cos::check_remote(&c)? {
        Some(m) => m,
        None => cos::Manifest { rev, device: String::new(), updated_at, assets, asset_hashes: Default::default(), db_bytes: 0, hash: String::new(), enc: String::new(), salt: String::new(), pass_check: String::new() },
    };
    cos::pull_workspace(&c, std::path::Path::new(&dir), &m, &cfg.passphrase)
}

/// Android 应用内更新：调起系统安装器（FileProvider content:// URI + APK MIME）。
/// 做成顶层命令走默认 ACL；插件命令（plugin:apk_install|install）需要额外权限声明。
#[tauri::command]
fn install_apk(app: tauri::AppHandle, path: String) -> Result<(), String> {
    use apk_install::ApkInstallExt;
    app.apk_install().install(&path)
}

// ---------------- WebDAV 云同步（坚果云等） ----------------

#[derive(serde::Deserialize)]
struct WebDavSyncCfg {
    url: String,
    user: String,
    key: String,
    /// 端到端加密同步密码（空 = 明文同步）
    #[serde(default)]
    passphrase: String,
}

fn to_webdav_cfg(c: &WebDavSyncCfg) -> webdav::WebDavCfg {
    webdav::WebDavCfg {
        url: c.url.trim().to_string(),
        user: c.user.trim().to_string(),
        key: c.key.clone(),
    }
}

#[tauri::command]
fn webdav_test(cfg: WebDavSyncCfg) -> Result<String, String> {
    webdav::test_config(&to_webdav_cfg(&cfg))
}

#[tauri::command]
fn webdav_push(dir: String, cfg: WebDavSyncCfg, device: String, rev: i64, since: i64, base_hash: String) -> Result<webdav::PushReport, String> {
    webdav::push_workspace(&to_webdav_cfg(&cfg), std::path::Path::new(&dir), device, rev, since, &base_hash, &cfg.passphrase)
}

#[tauri::command]
fn webdav_check(cfg: WebDavSyncCfg) -> Result<Option<webdav::Manifest>, String> {
    webdav::check_remote(&to_webdav_cfg(&cfg))
}

#[tauri::command]
fn webdav_pull(dir: String, cfg: WebDavSyncCfg, rev: i64, assets: Vec<String>, updated_at: i64) -> Result<webdav::PullReport, String> {
    let c = to_webdav_cfg(&cfg);
    // 同 cos_pull：取云端真实 manifest（含 hash），否则 baseHash 回填不上 → pull/reload 死循环
    let m = match webdav::check_remote(&c)? {
        Some(m) => m,
        None => webdav::Manifest { rev, device: String::new(), updated_at, assets, asset_hashes: Default::default(), db_bytes: 0, hash: String::new(), enc: String::new(), salt: String::new(), pass_check: String::new() },
    };
    webdav::pull_workspace(&c, std::path::Path::new(&dir), &m, &cfg.passphrase)
}

// ---------------- 应用内更新 ----------------

#[tauri::command]
fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

// ---------------- 系统扩展：开机自启 / AI ----------------

#[tauri::command]
fn get_autostart() -> system_ext::AutostartState {
    system_ext::get_autostart()
}

#[tauri::command]
fn set_autostart(enabled: bool) -> Result<system_ext::AutostartState, String> {
    system_ext::set_autostart(enabled)
}

/* ---------- 手机端原生录音（Android RecorderPlugin） ---------- */

#[tauri::command]
fn rec_start(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().start()
}
#[tauri::command]
fn rec_pause(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().pause()
}
#[tauri::command]
fn rec_resume(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().resume()
}
#[tauri::command]
fn rec_stop(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().stop()
}
#[tauri::command]
fn rec_cancel(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().cancel()
}
#[tauri::command]
fn rec_rotate(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().rotate()
}
#[tauri::command]
fn rec_cleanup(app: AppHandle, paths: Vec<String>) -> Result<serde_json::Value, String> {
    app.recorder().cleanup(paths)
}
#[tauri::command]
fn rec_amp(app: AppHandle) -> Result<serde_json::Value, String> {
    app.recorder().amplitude()
}

/// 把录好的音频入库为内容寻址资产（不把大 base64 回传前端；导入后清理临时录音文件）
#[tauri::command]
fn store_recording_asset(app: AppHandle, path: String, name: Option<String>) -> Result<AssetMeta, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    let src = Path::new(&path);
    let bytes = std::fs::read(src).map_err(|e| format!("读取录音失败: {e}"))?;
    if bytes.is_empty() {
        return Err("录音文件为空".into());
    }
    let disp = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| src.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "录音.m4a".into()));
    let ext = Path::new(&disp)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .or_else(|| src.extension().map(|s| s.to_string_lossy().to_lowercase()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "m4a".into());
    let asset = store::put_asset(&dir, &bytes, &ext)?;
    let mime = mime_of(&ext);
    let size = bytes.len() as u64;
    // 保留原录音文件：转写失败后「重试转写」还要按原路径再读一次（缓存目录由系统自动清理）
    Ok(AssetMeta { asset, name: disp, size, mime, data_url: String::new() })
}

/// 直接读本地录音文件做语音转写（不经 IPC 传大 base64）
#[tauri::command]
fn ai_transcribe_file(cfg: system_ext::AiConfig, path: String, filename: String, language: String) -> Result<String, String> {
    system_ext::ai_transcribe_file(cfg, path, filename, language)
}

#[tauri::command]
fn ai_test(cfg: system_ext::AiConfig) -> Result<String, String> {
    system_ext::ai_test(cfg)
}

#[tauri::command]
fn ai_list_models(cfg: system_ext::AiConfig) -> Result<Vec<String>, String> {
    system_ext::ai_list_models(&cfg)
}

#[tauri::command]
fn ai_probe(cfg: system_ext::AiConfig, kind: String) -> Result<String, String> {
    system_ext::ai_probe(&cfg, &kind)
}

#[tauri::command]
fn ai_chat(cfg: system_ext::AiConfig, system: String, user: String, max_tokens: u32) -> Result<String, String> {
    system_ext::ai_chat(cfg, system, user, max_tokens)
}

#[tauri::command]
fn ai_vision(cfg: system_ext::AiConfig, system: String, prompt: String, images: Vec<String>, max_tokens: u32) -> Result<String, String> {
    system_ext::ai_vision(cfg, system, prompt, images, max_tokens)
}

#[tauri::command]
fn ai_transcribe(cfg: system_ext::AiConfig, data_url: String, filename: String, language: String) -> Result<String, String> {
    system_ext::ai_transcribe(cfg, data_url, filename, language)
}

#[tauri::command]
async fn check_update(source: String) -> Result<Option<updater::UpdateInfo>, String> {
    // 网络请求使用阻塞线程池，避免两个清单请求占用窗口事件线程。
    tauri::async_runtime::spawn_blocking(move || updater::check(&source))
        .await
        .map_err(|_| "更新检查任务中断".to_string())?
}

#[tauri::command]
fn download_update(
    app: AppHandle,
    url: String,
    size: i64,
    sha256: String,
) -> Result<String, String> {
    let file = updater::UpdateFile { url, size, sha256 };
    let name = if updater::platform_key() == "android" {
        "墨云笔记-update.apk"
    } else {
        "墨云笔记-update.exe"
    };
    let path = updater::download_and_verify(&app, &file, name)?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn apply_update(app: AppHandle, path: String) -> Result<(), String> {
    updater::apply(&app, std::path::Path::new(&path))
}

#[tauri::command]
fn read_docx(path: String) -> Result<docx::DocPreview, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("读取失败: {e}"))?;
    docx::parse(&bytes)
}

// ---------------- 网页剪藏 / 系统 OCR / OneNote .one 导入 ----------------

#[tauri::command]
fn clip_fetch(url: String) -> Result<clip::FetchedPage, String> {
    clip::fetch_page(&url)
}

#[tauri::command]
fn clip_image(app: AppHandle, url: String, referer: String) -> Result<AssetMeta, String> {
    let dir = data_dir(&app)?;
    clip::fetch_image(&dir, &url, &referer)
}

#[tauri::command]
fn system_ocr(data_url: String, name: String) -> Result<String, String> {
    ocr::recognize_data_url(&data_url, &name)
}

#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    let u = url.trim();
    let lower = u.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("只支持打开 http / https / mailto 链接".into());
    }
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(u, None::<&str>)
        .map_err(|e| format!("打开链接失败: {e}"))
}

// ---------------- 外部笔记仓库导入导出（Obsidian 仓库 / Notion ZIP） ----------------

#[tauri::command]
fn import_markdown_folder(path: String) -> Result<migrate::VaultImport, String> {
    migrate::import_folder(&path)
}

#[tauri::command]
fn import_notion_zip(path: String) -> Result<migrate::VaultImport, String> {
    migrate::import_zip(&path)
}

#[tauri::command]
fn export_vault_zip(
    app: AppHandle,
    path: String,
    files: Vec<migrate::ExportFile>,
    assets: Vec<String>,
) -> Result<usize, String> {
    let dir = data_dir(&app)?;
    migrate::export_zip(&dir, &path, &files, &assets)
}

#[derive(Serialize)]
struct AssetLite {
    asset: String,
    name: String,
    size: u64,
    mime: String,
}

/// 仅返回入库后的附件名（不把 data URL 再回传一遍，迁移大量图片时省流量）
#[tauri::command]
fn import_asset_b64(app: AppHandle, name: String, b64: String) -> Result<AssetLite, String> {
    let dir = data_dir(&app)?;
    store::ensure_layout(&dir)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("图片解码失败: {e}"))?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("文件太大（超过 20 MB）".into());
    }
    let ext = Path::new(&name)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| "png".into());
    let asset = store::put_asset(&dir, &bytes, &ext)?;
    let mime = mime_of(&ext);
    Ok(AssetLite {
        asset,
        name,
        size: bytes.len() as u64,
        mime,
    })
}

const MAX_ONE_BYTES: u64 = 256 * 1024 * 1024;

fn import_one_inner(app: &AppHandle, bytes: &[u8], file_name: &str) -> Result<onenote::OneDoc, String> {
    let mut doc = onenote::parse(bytes, file_name)?;
    let dir = data_dir(app)?;
    onenote::store_images(&mut doc, &dir)?;
    Ok(doc)
}

#[tauri::command]
fn import_one(app: AppHandle, path: String) -> Result<onenote::OneDoc, String> {
    let p = Path::new(&path);
    let meta = std::fs::metadata(p).map_err(|e| format!("读取文件失败: {e}"))?;
    if meta.len() > MAX_ONE_BYTES {
        return Err("文件太大（超过 256 MB），无法导入".into());
    }
    let bytes = std::fs::read(p).map_err(|e| format!("读取文件失败: {e}"))?;
    let name = p
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "导入.one".into());
    import_one_inner(&app, &bytes, &name)
}

#[tauri::command]
fn import_one_bytes(app: AppHandle, name: String, b64: String) -> Result<onenote::OneDoc, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64.as_bytes())
        .map_err(|e| format!("文件解码失败: {e}"))?;
    if bytes.len() as u64 > MAX_ONE_BYTES {
        return Err("文件太大（超过 256 MB），无法导入".into());
    }
    import_one_inner(&app, &bytes, &name)
}

#[tauri::command]
fn read_text_file(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("读取失败: {e}"))?;
    Ok(tables::decode_text(&bytes))
}

#[tauri::command]
fn copy_asset_out(app: AppHandle, asset: String, dest: String) -> Result<(), String> {
    let dir = data_dir(&app)?;
    std::fs::copy(dir.join("assets").join(asset), &dest).map_err(|e| format!("导出附件失败: {e}"))?;
    Ok(())
}

/// 把内嵌附件复制到系统剪贴板（Windows：CF_HDROP 文件列表 + 路径文本），
/// 之后可在资源管理器 / 微信 / 邮件里直接 Ctrl+V 粘贴这个文件。
/// 内嵌原件是按内容哈希命名的（如 `0595d615ec541bd0b101.docx`），先复制一份到
/// `clipboard/<原文件名>` 再放进剪贴板，粘贴出来的文件名才是用户原本看到的名称。
#[tauri::command]
fn copy_asset_to_clipboard(app: AppHandle, asset: String, name: String) -> Result<(), String> {
    let dir = data_dir(&app)?;
    let src = asset_path(app.clone(), asset)?;
    let safe = sanitize_file_name(&name);
    let fname = if safe.is_empty() || safe == "." || safe == ".." {
        Path::new(&src)
            .file_name()
            .map(|x| x.to_string_lossy().to_string())
            .unwrap_or_else(|| "附件".into())
    } else {
        safe
    };
    let stage = dir.join("clipboard");
    let _ = std::fs::remove_dir_all(&stage);
    std::fs::create_dir_all(&stage).map_err(|e| format!("创建剪贴板暂存目录失败: {e}"))?;
    let dest = stage.join(&fname);
    std::fs::copy(&src, &dest).map_err(|e| format!("准备剪贴板文件失败: {e}"))?;
    copy_file_to_clipboard(&dest)
}

/// DROPFILES 头（20 字节）+ UTF-16 路径 + 结尾双 0（CF_HDROP 负载）
#[cfg_attr(not(windows), allow(dead_code))]
fn dropfiles_payload(path: &Path) -> Vec<u8> {
    #[cfg(windows)]
    use std::os::windows::ffi::OsStrExt;
    #[cfg(not(windows))]
    let wide: Vec<u16> = path.to_string_lossy().encode_utf16().collect();
    #[cfg(windows)]
    let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    #[repr(C)]
    struct DropFiles {
        p_files: u32,
        pt_x: i32,
        pt_y: i32,
        f_nc: i32,
        f_wide: i32,
    }
    let head_size = std::mem::size_of::<DropFiles>();
    let head = DropFiles { p_files: head_size as u32, pt_x: 0, pt_y: 0, f_nc: 0, f_wide: 1 };
    let mut out = vec![0u8; head_size + (wide.len() + 2) * 2];
    unsafe {
        std::ptr::copy_nonoverlapping(&head as *const DropFiles as *const u8, out.as_mut_ptr(), head_size);
    }
    for (i, u) in wide.iter().enumerate() {
        let b = u.to_le_bytes();
        out[head_size + i * 2] = b[0];
        out[head_size + i * 2 + 1] = b[1];
    }
    out
}

/// CF_UNICODETEXT 负载：UTF-16 路径 + 结尾 0
#[cfg_attr(not(windows), allow(dead_code))]
fn unicode_text_payload(path: &Path) -> Vec<u8> {
    #[cfg(windows)]
    use std::os::windows::ffi::OsStrExt;
    #[cfg(not(windows))]
    let wide: Vec<u16> = path.to_string_lossy().encode_utf16().chain(std::iter::once(0)).collect();
    #[cfg(windows)]
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut out = vec![0u8; wide.len() * 2];
    for (i, u) in wide.iter().enumerate() {
        let b = u.to_le_bytes();
        out[i * 2] = b[0];
        out[i * 2 + 1] = b[1];
    }
    out
}

#[cfg(windows)]
fn copy_file_to_clipboard(path: &Path) -> Result<(), String> {
    use windows_sys::Win32::Foundation::{GlobalFree, HANDLE};
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
    };
    use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;
    const CF_HDROP: u32 = 15;
    // GMEM_MOVEABLE | GMEM_ZEROINIT
    const GMEM_FLAGS: u32 = 0x0002 | 0x0040;

    let drop = dropfiles_payload(path);
    let text = unicode_text_payload(path);

    unsafe {
        let alloc_copy = |bytes: &[u8]| -> Result<HANDLE, String> {
            let h = GlobalAlloc(GMEM_FLAGS, bytes.len());
            if h.is_null() {
                return Err("内存不足，无法复制附件".into());
            }
            let p = GlobalLock(h) as *mut u8;
            if p.is_null() {
                GlobalFree(h);
                return Err("无法锁定剪贴板内存".into());
            }
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
            GlobalUnlock(h);
            Ok(h as HANDLE)
        };
        let hdrop = alloc_copy(&drop)?;
        let htext = alloc_copy(&text).ok();

        let mut opened = false;
        for _ in 0..12 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        if !opened {
            GlobalFree(hdrop);
            if let Some(h) = htext {
                GlobalFree(h);
            }
            return Err("剪贴板正被其他程序占用，请稍后重试".into());
        }
        EmptyClipboard();
        // SetClipboardData 成功后内存归系统所有，不能再释放
        let ok = !SetClipboardData(CF_HDROP, hdrop).is_null();
        if !ok {
            GlobalFree(hdrop);
        }
        if let Some(h) = htext {
            if SetClipboardData(CF_UNICODETEXT, h).is_null() {
                GlobalFree(h);
            }
        }
        CloseClipboard();
        if !ok {
            return Err("写入剪贴板失败".into());
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn copy_file_to_clipboard(_path: &Path) -> Result<(), String> {
    Err("当前平台不支持复制附件到剪贴板".into())
}

#[cfg(test)]
mod clipboard_tests {
    use super::*;

    #[test]
    fn dropfiles_payload_has_header_and_wide_path() {
        let payload = dropfiles_payload(Path::new("C:////tmp////密钥.key"));
        assert_eq!(payload.len() % 2, 0);
        assert_eq!(u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]), 20);
        let ptx = i32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
        let pty = i32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]);
        let fwide = i32::from_le_bytes([payload[16], payload[17], payload[18], payload[19]]);
        assert_eq!((ptx, pty, fwide), (0, 0, 1));
        let tail = &payload[20..];
        let units: Vec<u16> = tail.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(String::from_utf16_lossy(&units[..units.len() - 2]), "C:////tmp////密钥.key");
        assert_eq!(&units[units.len() - 2..], &[0, 0]);
    }

    #[test]
    fn unicode_text_payload_null_terminated() {
        let payload = unicode_text_payload(Path::new("C:////tmp////a.txt"));
        let units: Vec<u16> = payload.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(units.last(), Some(&0));
        assert_eq!(String::from_utf16_lossy(&units[..units.len() - 1]), "C:////tmp////a.txt");
    }
}

#[tauri::command]
fn reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let target = if Path::new(&path).is_dir() {
        path.clone()
    } else {
        Path::new(&path)
            .parent()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or(path.clone())
    };
    app.opener()
        .open_path(target, None::<&str>)
        .map_err(|e| format!("打开目录失败: {e}"))
}

fn mime_of(ext: &str) -> String {
    match ext {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "ogg" => "audio/ogg",
        "mp4" => "video/mp4",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
    .to_string()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut ctx = tauri::generate_context!();
    apply_webview_arg_overrides(&mut ctx);
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(apk_install::init())
        .plugin(recorder::init())
        .invoke_handler(tauri::generate_handler![
            ws_info,
            load_db,
            recover_db,
            save_db,
            write_mirror,
            write_mirror_patch,
            store_asset_b64,
            import_table,
            import_table_bytes,
            parse_table_text,
            export_xlsx,
            sync_sheet,
            asset_path,
            file_mtime,
            open_external,
            table_to_temp,
            prepare_external,
            prepare_external_from,
            copy_into_asset,
            import_asset,
            import_asset_bytes,
            asset_data,
            save_version,
            list_versions,
            read_version,
            write_text_file,
            read_text_file,
            cos_test,
            cos_push,
            cos_check,
            cos_pull,
            install_apk,
            rec_start,
            rec_pause,
            rec_resume,
            rec_stop,
            rec_cancel,
            rec_rotate,
            rec_cleanup,
            rec_amp,
            store_recording_asset,
            ai_transcribe_file,
            webdav_test,
            webdav_push,
            webdav_check,
            webdav_pull,
            app_version,
            get_autostart,
            set_autostart,
            ai_test,
            ai_list_models,
            ai_probe,
            ai_chat,
            ai_vision,
            ai_transcribe,
            check_update,
            download_update,
            apply_update,
            read_docx,
            clip_fetch,
            clip_image,
            system_ocr,
            open_url,
            import_one,
            import_one_bytes,
            import_markdown_folder,
            import_notion_zip,
            export_vault_zip,
            import_asset_b64,
            copy_asset_out,
            copy_asset_to_clipboard,
            reveal_path
        ])
        .build(ctx)
        .expect("墨云笔记启动失败")
        .run(|app, event| {
            if let tauri::RunEvent::Ready = event {
                updater::cleanup_old();
                // 桌面端：窗口就绪后按屏幕尺寸铺开，避免小窗口在大屏上浪费空间
                #[cfg(desktop)]
                if let Some(win) = app.get_webview_window("main") {
                    if let Ok(Some(mon)) = win.current_monitor() {
                        let scale = mon.scale_factor();
                        let w = mon.size().width as f64 / scale * 0.94;
                        let h = mon.size().height as f64 / scale * 0.92;
                        let _ = win.set_size(tauri::LogicalSize::new(w, h));
                        let _ = win.center();
                    }
                }
            }
        });
}

/// WebView2 启动参数运行期兜底：
/// 默认参数来自 `tauri.conf.json`（仅 `--disable-gpu`，保留 Chromium 沙箱与严格 CSP）。
/// 个别受限环境（例如本机去掉沙箱后 WebView2 窗口空白/无法创建）可显式降级：
///   - `INKNOTE_NO_SANDBOX=1`：追加 `--no-sandbox`，并在数据目录写入 `webview-nosandbox.flag`，
///     之后直接双击 exe 也自动带该参数（仅记住这台机器，不改变默认安全配置）；
///   - `INKNOTE_NO_SANDBOX=0`：清除该标记并恢复默认（沙箱开启）；
///   - `INKNOTE_WEBVIEW_ARGS=...`：完全覆盖 additionalBrowserArgs（排障用）。
fn apply_webview_arg_overrides<R: tauri::Runtime>(ctx: &mut tauri::Context<R>) {
    #[cfg(windows)]
    {
        let flag = std::env::var("APPDATA")
            .ok()
            .map(|p| std::path::PathBuf::from(p).join("com.inknote.app").join("webview-nosandbox.flag"));
        let env_mode = std::env::var("INKNOTE_NO_SANDBOX").unwrap_or_default();
        let full = std::env::var("INKNOTE_WEBVIEW_ARGS").unwrap_or_default();
        if env_mode == "0" {
            if let Some(f) = &flag {
                let _ = std::fs::remove_file(f);
            }
        }
        let mut use_no_sandbox = env_mode == "1";
        if use_no_sandbox {
            if let Some(f) = &flag {
                if let Some(dir) = f.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(f, "1");
            }
        } else if flag.as_ref().map(|f| f.exists()).unwrap_or(false) {
            use_no_sandbox = true;
        }
        for w in ctx.config_mut().app.windows.iter_mut() {
            if !full.trim().is_empty() {
                w.additional_browser_args = Some(full.trim().to_string());
            } else if use_no_sandbox {
                let base = w.additional_browser_args.clone().unwrap_or_default();
                w.additional_browser_args = Some(format!("{base} --no-sandbox").trim().to_string());
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = ctx;
    }
}
