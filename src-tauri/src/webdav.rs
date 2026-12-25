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
    passphrase: &str,
) -> Result<PushReport, String> {
    let db_path = dir.join("inknote.json");
    if !db_path.exists() {
        return Err("本地没有找到笔记数据（inknote.json）".into());
    }
    let db = std::fs::read(&db_path).map_err(|e| format!("读取本地数据失败: {e}"))?;

    // 残缺闸 + 内容哈希乐观锁（与 COS 一致，防别的设备新内容被覆盖）
    let remote = check_remote(cfg)?;
    if let Some(remote) = &remote {
        if crate::store::legacy_size_guard(crate::store::local_sync_bytes(dir, db.len()), remote.db_bytes, &remote.hash) {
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

    // 脱敏后按需加密封装（未设置同步密码时与旧版明文同步完全一致）
    let db_out = crate::store::sanitize_for_sync(&db);
    let r_enc = remote.as_ref().map(|r| r.enc.as_str()).unwrap_or("");
    let r_salt = remote.as_ref().map(|r| r.salt.as_str()).unwrap_or("");
    let r_check = remote.as_ref().map(|r| r.pass_check.as_str()).unwrap_or("");
    let r_bytes = remote.as_ref().map(|r| r.db_bytes).unwrap_or(0);
    let r_hash = remote.as_ref().map(|r| r.hash.as_str()).unwrap_or("");
    let migrating_to_enc = !passphrase.trim().is_empty() && r_enc.is_empty();
    let sealed = crate::e2ee::seal_for_push(&db_out, passphrase, r_enc, r_salt, r_check, r_bytes, base_hash, r_hash)?;

    // 收集附件（按修改时间增量）；首次切换到端到端加密时全部重新上传为密文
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
            if mtime > since_millis - 5000 || migrating_to_enc {
                let data = std::fs::read(e.path()).map_err(|er| format!("读取附件 {name} 失败: {er}"))?;
                let payload = match &sealed.key {
                    Some(k) => crate::e2ee::encrypt(k, &data)?,
                    None => data,
                };
                put_object(cfg, &format!("inknote/assets/{name}"), &payload)?;
                uploaded += 1;
            }
        }
    }

    put_object(cfg, "inknote/inknote.json", &sealed.blob)?;

    let rev = prev_rev + 1;
    let manifest = Manifest {
        rev,
        device,
        updated_at: chrono::Utc::now().timestamp_millis(),
        assets,
        db_bytes: sealed.blob.len() as i64,
        hash: sealed.hash.clone(),
        enc: sealed.enc,
        salt: sealed.salt,
        pass_check: sealed.pass_check,
    };
    let body = serde_json::to_vec(&manifest).map_err(|e| format!("序列化 manifest 失败: {e}"))?;
    put_object(cfg, "inknote/manifest.json", &body)?;

    Ok(PushReport {
        rev,
        hash: sealed.hash,
        uploaded_assets: uploaded,
        db_bytes: db_out.len(),
    })
}

/// 拉取：先备份本地，再写入云端数据与缺失附件
pub fn pull_workspace(cfg: &WebDavCfg, dir: &Path, manifest: &Manifest, passphrase: &str) -> Result<PullReport, String> {
    let db_path = dir.join("inknote.json");
    let mut backup = String::new();
    if db_path.exists() {
        let ts = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let b = dir.join(format!("inknote-local-{ts}.json"));
        std::fs::copy(&db_path, &b).map_err(|e| format!("备份本地数据失败: {e}"))?;
        backup = b.to_string_lossy().to_string();
    }
    let raw = get_object(cfg, "inknote/inknote.json")?.ok_or("云端没有主数据文件")?;
    // 云端为端到端加密时先在本机解密；密码不对/未填会在改动本地数据之前报错返回
    let (db, enc_key) = crate::e2ee::open_pulled(&raw, &manifest.enc, &manifest.salt, &manifest.pass_check, passphrase)?;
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
                let plain = match &enc_key {
                    Some(k) if crate::e2ee::is_encrypted(&data) => {
                        crate::e2ee::decrypt(k, &data).map_err(|e| format!("解密附件 {name} 失败: {e}"))?
                    }
                    _ => data, // 明文附件（未开启加密或迁移前的历史附件）
                };
                std::fs::write(&p, &plain).map_err(|e| format!("写入附件 {name} 失败: {e}"))?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /// 最小可用的内存 WebDAV 服务（PUT/GET/MKCOL），用于端到端加密同步的完整往返测试
    fn mock_dav() -> (String, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let store: Arc<Mutex<HashMap<String, Vec<u8>>>> = Arc::new(Mutex::new(HashMap::new()));
        let st = store.clone();
        std::thread::spawn(move || {
            for conn in l.incoming() {
                let Ok(mut s) = conn else { break };
                let st = st.clone();
                std::thread::spawn(move || {
                    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 8192];
                    let head_end = loop {
                        match s.read(&mut tmp) {
                            Ok(0) => return,
                            Ok(n) => {
                                buf.extend_from_slice(&tmp[..n]);
                                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                    break pos;
                                }
                            }
                            Err(_) => return,
                        }
                    };
                    let headers = String::from_utf8_lossy(&buf[..head_end]).to_string();
                    let mut lines = headers.lines();
                    let req_line = lines.next().unwrap_or("");
                    let mut it = req_line.split_whitespace();
                    let method = it.next().unwrap_or("").to_string();
                    let path = it.next().unwrap_or("").trim_start_matches('/').to_string();
                    let mut cl = 0usize;
                    for l in lines {
                        if let Some((k, v)) = l.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                cl = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    let mut body = buf[head_end + 4..].to_vec();
                    while body.len() < cl {
                        match s.read(&mut tmp) {
                            Ok(0) => break,
                            Ok(n) => body.extend_from_slice(&tmp[..n]),
                            Err(_) => break,
                        }
                    }
                    body.truncate(cl);
                    let (status, resp_body): (&str, Vec<u8>) = match method.as_str() {
                        "MKCOL" => ("201 Created", Vec::new()),
                        "PUT" => {
                            st.lock().unwrap().insert(path, body);
                            ("200 OK", Vec::new())
                        }
                        "GET" => match st.lock().unwrap().get(&path) {
                            Some(v) => ("200 OK", v.clone()),
                            None => ("404 Not Found", Vec::new()),
                        },
                        "DELETE" => {
                            st.lock().unwrap().remove(&path);
                            ("204 No Content", Vec::new())
                        }
                        _ => ("405 Method Not Allowed", Vec::new()),
                    };
                    let resp = format!(
                        "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        resp_body.len()
                    );
                    let _ = s.write_all(resp.as_bytes());
                    let _ = s.write_all(&resp_body);
                });
            }
        });
        (format!("http://{}", addr), store)
    }

    fn tmp_dir(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("inknote-e2ee-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("assets")).unwrap();
        d
    }

    fn dav(url: &str) -> WebDavCfg {
        WebDavCfg { url: url.to_string(), user: "u".into(), key: "k".into() }
    }

    #[test]
    fn e2ee_push_pull_two_devices_roundtrip() {
        let (url, store) = mock_dav();
        let a = tmp_dir("a");
        let b = tmp_dir("b");
        let db_a = r#"{"prefs":{"theme":"dark"},"notebooks":[],"pages":{"p1":{"id":"p1","title":"A的私密笔记","blocks":[{"id":"b1","type":"text","html":"TOP-SECRET-CONTENT"}]}}}"#;
        std::fs::write(a.join("inknote.json"), db_a).unwrap();
        std::fs::write(a.join("assets/apic.png"), b"TOP-SECRET-ASSET").unwrap();

        // 1) 设备 A 首次推送（明文）
        let r1 = push_workspace(&dav(&url), &a, "devA".into(), 0, 0, "", "").unwrap();
        let m1 = check_remote(&dav(&url)).unwrap().unwrap();
        assert!(m1.enc.is_empty(), "未设同步密码时应保持明文同步");

        // 2) 设备 B 拉取明文（合并逻辑会重排 JSON 键，按语义比较）
        let json_eq = |path: &std::path::Path, expect: &str| {
            let got: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
            let exp: serde_json::Value = serde_json::from_str(expect).unwrap();
            assert_eq!(got, exp, "本地 JSON 内容应与预期等价");
        };
        pull_workspace(&dav(&url), &b, &m1, "").unwrap();
        json_eq(&b.join("inknote.json"), db_a);
        assert_eq!(std::fs::read(b.join("assets/apic.png")).unwrap(), b"TOP-SECRET-ASSET");

        // 3) A 开启端到端加密（本机基线 == 云端明文指纹，允许切换）
        let r2 = push_workspace(&dav(&url), &a, "devA".into(), r1.rev, 0, &r1.hash, "correct-pass").unwrap();
        assert_ne!(r2.hash, r1.hash);
        {
            let g = store.lock().unwrap();
            let payload = g.get("inknote/inknote.json").unwrap();
            assert!(crate::e2ee::is_encrypted(payload), "云端主数据必须是 INKENC1 密文");
            assert!(!payload.windows(17).any(|w| w == b"TOP-SECRET-CONTENT"));
            let asset = g.get("inknote/assets/apic.png").unwrap();
            assert!(crate::e2ee::is_encrypted(asset), "迁移时旧附件应重新上传为密文");
            assert!(!asset.windows(16).any(|w| w == b"TOP-SECRET-ASSET"));
            let man = String::from_utf8(g.get("inknote/manifest.json").unwrap().clone()).unwrap();
            assert!(man.contains("\"enc\":\"aes-256-gcm-v1\""));
            assert!(!man.contains("TOP-SECRET") && !man.contains("correct-pass"));
        }
        let m2 = check_remote(&dav(&url)).unwrap().unwrap();
        assert_eq!(m2.enc, "aes-256-gcm-v1");
        assert!(!m2.salt.is_empty() && !m2.pass_check.is_empty());

        // 4) B 未填密码 / 填错密码拉取：明确报错，且本地数据不被破坏
        let err = pull_workspace(&dav(&url), &b, &m2, "").unwrap_err();
        assert!(err.contains("端到端加密"), "{err}");
        let err2 = pull_workspace(&dav(&url), &b, &m2, "wrong-pass").unwrap_err();
        assert!(err2.contains("同步密码不对") || err2.contains("校验值"), "{err2}");
        json_eq(&b.join("inknote.json"), db_a);

        // 5) B 填对密码拉取：解密 + 合并成功，附件也解密回明文
        let r3 = pull_workspace(&dav(&url), &b, &m2, "correct-pass").unwrap();
        assert_eq!(r3.hash, m2.hash);
        let db_b = std::fs::read_to_string(b.join("inknote.json")).unwrap();
        assert!(db_b.contains("TOP-SECRET-CONTENT"));
        assert_eq!(std::fs::read(b.join("assets/apic.png")).unwrap(), b"TOP-SECRET-ASSET");

        // 6) B 改内容后带密码推送（复用 salt / 校验值），A 再拉取能解出新内容
        // 合并规则取「更丰富」的块，所以 B 的新内容写得比旧内容长，才能验证云端新版本被合并进来
        let db_b2 = db_b.replace("TOP-SECRET-CONTENT", "B新增的内容：这是设备B解锁加密云端后写入并重新加密上传的一段更长的文字");
        std::fs::write(b.join("inknote.json"), &db_b2).unwrap();
        let r4 = push_workspace(&dav(&url), &b, "devB".into(), r3.rev, 0, &r3.hash, "correct-pass").unwrap();
        let m4 = check_remote(&dav(&url)).unwrap().unwrap();
        assert_eq!(m4.salt, m2.salt, "已加密云端必须复用 salt");
        assert_eq!(m4.pass_check, m2.pass_check);
        pull_workspace(&dav(&url), &a, &m4, "correct-pass").unwrap();
        let db_a2 = std::fs::read_to_string(a.join("inknote.json")).unwrap();
        assert!(db_a2.contains("设备B解锁加密云端后写入"), "A 应能解密并合并 B 推送的新内容");

        // 7) 错误密码推送 / 明文推送覆盖加密云端：都必须被拒绝
        let perr = push_workspace(&dav(&url), &b, "devB".into(), r4.rev, 0, &r4.hash, "wrong-pass").unwrap_err();
        assert!(perr.contains("同步密码与云端不一致"), "{perr}");
        let perr2 = push_workspace(&dav(&url), &b, "devB".into(), r4.rev, 0, &r4.hash, "").unwrap_err();
        assert!(perr2.contains("拒绝用明文覆盖"), "{perr2}");

        let _ = std::fs::remove_dir_all(&a);
        let _ = std::fs::remove_dir_all(&b);
    }
}
