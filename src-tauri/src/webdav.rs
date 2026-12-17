//! WebDAV 云同步后端（坚果云 / 其它标准 WebDAV 服务）
//!
//! 坚果云 WebDAV 端点：https://dav.jianguoyun.com/dav/
//! 鉴权：HTTP Basic（账号邮箱 + 应用密码，不是登录密码）。
//!
//! 对象布局与 COS 完全一致（前缀 inknote/）：
//!   inknote/inknote.json    —— 笔记主数据
//!   inknote/manifest.json   —— {rev, device, updatedAt, assets, dbBytes}
//!   inknote/assets/<哈希名>  —— 附件（内容寻址，天然去重）
//! 因此直接复用 cos::Manifest / PushReport / PullReport，前端只需切换 provider。

use base64::Engine;
use std::io::Read;
use std::path::Path;
use serde::Deserialize;

// 复用 COS 的数据结构，保证两种 provider 的 JSON 形状完全一致。
pub use crate::cos::{Manifest, PullReport, PushReport};

#[derive(Deserialize, Clone)]
pub struct WebDavCfg {
    /// WebDAV 根地址，例如 https://dav.jianguoyun.com/dav/
    pub url: String,
    /// 账号（坚果云为邮箱）
    pub user: String,
    /// 应用密码（坚果云需在网页端单独生成）
    pub key: String,
}

impl WebDavCfg {
    fn base(&self) -> String {
        let s = self.url.trim().trim_end_matches('/');
        if s.is_empty() {
            "https://dav.jianguoyun.com/dav".into()
        } else {
            s.into()
        }
    }

    fn url_for(&self, key: &str) -> String {
        format!("{}/{}", self.base(), key)
    }

    fn auth(&self) -> String {
        let token = base64::engine::general_purpose::STANDARD
            .encode(format!("{}:{}", self.user.trim(), self.key.trim()).as_bytes());
        format!("Basic {}", token)
    }
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(60))
        .timeout_write(std::time::Duration::from_secs(60))
        .build()
}

fn err_msg(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => {
            let body = r.into_string().unwrap_or_default();
            let hint = match code {
                401 => "（账号或应用密码错误；坚果云请在网页端生成“应用密码”，不要用登录密码）",
                403 => "（无权限：检查账号或应用密码，或目录只读）",
                404 => "（路径不存在）",
                405 => "（方法不允许，或目录已存在）",
                409 => "（父目录不存在）",
                507 => "（云端存储空间不足）",
                _ => "",
            };
            let msg: String = body.chars().take(120).collect();
            if msg.trim().is_empty() {
                format!("WebDAV 返回 {}{}", code, hint)
            } else {
                format!("WebDAV 返回 {} {}：{}", code, hint, msg)
            }
        }
        ureq::Error::Transport(t) => format!("网络错误: {}", t),
        e => format!("请求失败: {}", e),
    }
}

/// 创建单层目录；已存在（405/409）视为成功。WebDAV 的 MKCOL 一次只能建一层。
fn mkcol(cfg: &WebDavCfg, dir: &str) -> Result<(), String> {
    let r = agent()
        .request("MKCOL", &cfg.url_for(dir))
        .set("Authorization", &cfg.auth())
        .call();
    match r {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(405, _)) | Err(ureq::Error::Status(409, _)) => Ok(()),
        Err(e) => Err(err_msg(e)),
    }
}

/// 确保 inknote/ 与 inknote/assets/ 两级目录存在
fn ensure_dirs(cfg: &WebDavCfg) -> Result<(), String> {
    mkcol(cfg, "inknote")?;
    mkcol(cfg, "inknote/assets")?;
    Ok(())
}

/// 上传一个对象（自动确保父目录存在）
fn put_object(cfg: &WebDavCfg, key: &str, data: &[u8]) -> Result<(), String> {
    if let Some(pos) = key.rfind('/') {
        mkcol(cfg, &key[..pos])?;
    }
    // send_bytes 会设置 Content-Length；部分 WebDAV 服务对 chunked 上传支持不佳
    let r = agent()
        .put(&cfg.url_for(key))
        .set("Authorization", &cfg.auth())
        .set("Content-Type", "application/octet-stream")
        .send_bytes(data);
    match r {
        Ok(_) => Ok(()),
        Err(e) => Err(err_msg(e)),
    }
}

/// 下载一个对象；不存在返回 None
fn get_object(cfg: &WebDavCfg, key: &str) -> Result<Option<Vec<u8>>, String> {
    match agent()
        .get(&cfg.url_for(key))
        .set("Authorization", &cfg.auth())
        .call()
    {
        Ok(r) => {
            let mut buf = Vec::new();
            r.into_reader()
                .take(64 * 1024 * 1024)
                .read_to_end(&mut buf)
                .map_err(|e| format!("读取响应失败: {e}"))?;
            Ok(Some(buf))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(e) => Err(err_msg(e)),
    }
}

/// 探针：上传再取回一段随机内容，验证地址、账号与应用密码
pub fn test_config(cfg: &WebDavCfg) -> Result<String, String> {
    if cfg.user.trim().is_empty() || cfg.key.trim().is_empty() {
        return Err("请先填写账号和应用密码".into());
    }
    let base = cfg.base();
    if !base.starts_with("http://") && !base.starts_with("https://") {
        return Err("WebDAV 地址需以 http:// 或 https:// 开头".into());
    }
    let probe = format!("inknote-probe-{}", chrono::Utc::now().timestamp_millis());
    let key = "inknote/probe.txt";
    put_object(cfg, key, probe.as_bytes())?;
    let back = get_object(cfg, key)?.ok_or("探针上传后取不回来")?;
    if back == probe.as_bytes() {
        Ok(format!("连接成功：{}", base))
    } else {
        Err("取回内容不一致".into())
    }
}

/// 查询云端最新版本
pub fn check_remote(cfg: &WebDavCfg) -> Result<Option<Manifest>, String> {
    match get_object(cfg, "inknote/manifest.json")? {
        Some(b) => {
            let m: Manifest = serde_json::from_slice(&b).map_err(|e| format!("manifest 解析失败: {e}"))?;
            Ok(Some(m))
        }
        None => Ok(None),
    }
}

/// 推送：主数据 + 新附件 + manifest（安全闸与 COS 一致，只防残缺覆盖）
pub fn push_workspace(
    cfg: &WebDavCfg,
    dir: &Path,
    device: String,
    prev_rev: i64,
    since_millis: i64,
    base_hash: &str,
) -> Result<PushReport, String> {
    let db_path = dir.join("inknote.json");
    if !db_path.exists() {
        return Err("本地没有找到笔记数据（inknote.json）".into());
    }
    let db = std::fs::read(&db_path).map_err(|e| format!("读取本地数据失败: {e}"))?;

    // 残缺闸 + 内容哈希乐观锁（与 COS 一致，防别的设备新内容被覆盖）
    if let Some(remote) = check_remote(cfg)? {
        if remote.db_bytes > 0 && (db.len() as i64) * 16 < remote.db_bytes * 10 {
            return Err(format!(
                "本地数据明显少于云端（{} / {} 字节），拒绝覆盖；请先点「立即下载」拉取最新数据",
                db.len(), remote.db_bytes
            ));
        }
        if !remote.hash.is_empty() && !base_hash.is_empty() && remote.hash != base_hash {
            return Err(format!(
                "云端已被其它设备更新（指纹 {}），已阻止覆盖；请先「立即下载」合并后再上传",
                &remote.hash[..remote.hash.len().min(12)]
            ));
        }
    }

    let mut assets: Vec<String> = Vec::new();
    let mut uploaded = 0usize;
    let asset_dir = dir.join("assets");
    if let Ok(rd) = std::fs::read_dir(&asset_dir) {
        let mut files: Vec<_> = rd
            .filter_map(|e| e.ok())
            .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
            .collect();
        files.sort_by_key(|e| e.file_name());
        for e in files {
            let name = e.file_name().to_string_lossy().to_string();
            let mtime = e
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            assets.push(name.clone());
            if mtime > since_millis - 5000 {
                let data = std::fs::read(e.path()).map_err(|er| format!("读取附件 {name} 失败: {er}"))?;
                put_object(cfg, &format!("inknote/assets/{name}"), &data)?;
                uploaded += 1;
            }
        }
    }

    // 脱敏后上传：API Key 等本机私有配置不进云端
    let db_out = crate::store::sanitize_for_sync(&db);
    let hash = crate::store::content_hash(&db_out);
    put_object(cfg, "inknote/inknote.json", &db_out)?;

    let rev = prev_rev + 1;
    let manifest = Manifest {
        rev,
        device,
        updated_at: chrono::Utc::now().timestamp_millis(),
        assets,
        db_bytes: db_out.len() as i64,
        hash: hash.clone(),
    };
    let body = serde_json::to_vec(&manifest).map_err(|e| format!("序列化 manifest 失败: {e}"))?;
    put_object(cfg, "inknote/manifest.json", &body)?;

    Ok(PushReport {
        rev,
        hash,
        uploaded_assets: uploaded,
        db_bytes: db_out.len(),
    })
}

/// 拉取：先备份本地，再写入云端数据与缺失附件
pub fn pull_workspace(cfg: &WebDavCfg, dir: &Path, manifest: &Manifest) -> Result<PullReport, String> {
    let db_path = dir.join("inknote.json");
    let mut backup = String::new();
    if db_path.exists() {
        let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let b = dir.join(format!("inknote-local-{ts}.json"));
        std::fs::copy(&db_path, &b).map_err(|e| format!("备份本地数据失败: {e}"))?;
        backup = b.to_string_lossy().to_string();
    }
    let db = get_object(cfg, "inknote/inknote.json")?.ok_or("云端没有主数据文件")?;
    // 按页面合并：两端各自写过的内容都不丢（修复整份覆盖导致的多设备丢笔记）
    let merged = if db_path.exists() {
        let local_bytes = std::fs::read(&db_path).unwrap_or_default();
        crate::store::merge_on_pull(&local_bytes, &db)
    } else {
        db.clone()
    };
    std::fs::write(&db_path, &merged).map_err(|e| format!("写入本地数据失败: {e}"))?;

    let asset_dir = dir.join("assets");
    std::fs::create_dir_all(&asset_dir).map_err(|e| format!("创建附件目录失败: {e}"))?;
    let mut got = 0usize;
    for name in &manifest.assets {
        let p = asset_dir.join(name);
        if !p.exists() {
            if let Some(data) = get_object(cfg, &format!("inknote/assets/{name}"))? {
                std::fs::write(&p, &data).map_err(|e| format!("写入附件 {name} 失败: {e}"))?;
                got += 1;
            }
        }
    }
    let _ = ensure_dirs(cfg);
    Ok(PullReport {
        rev: manifest.rev,
        assets: got,
        backup,
        hash: manifest.hash.clone(),
    })
}
