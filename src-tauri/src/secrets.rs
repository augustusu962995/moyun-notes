//! 本机敏感凭据（AI API Key、COS SecretKey、WebDAV 应用密码）的独立存储。
//!
//! 这些字段不再以明文写进 `inknote.json`（也不进滚动备份、不上传云端），而是：
//! - **Windows**：写入系统凭据管理器（Windows Credential Manager，由 DPAPI 按当前用户加密）；
//! - **其他平台（含 Android / Linux / macOS 兜底）**：写入应用私有目录 `secrets.json`
//!   （仅本应用数据目录可读；Android 上即应用沙箱，其它应用无法访问）。
//!
//! `store::save` 落盘前调用 [`extract`]：把敏感字段从 JSON 中摘出写入凭据库；
//! `store::load` 读盘后调用 [`hydrate`]：把凭据库里的值填回内存 JSON，
//! 前端代码无需改动即可继续使用 `prefs.ai.apiKey` 等字段。
//! 写入后回读核对，失败则阻止本次保存，不将密钥退回到笔记文件。

use std::path::Path;

/// (prefs 下的配置块, 字段名, 凭据 ID)
pub const FIELDS: [(&str, &str, &str); 5] = [
    ("ai", "apiKey", "ai.apiKey"),
    ("ai", "audioApiKey", "ai.audioApiKey"),
    ("sync", "key", "sync.secretKey"),
    ("sync", "davKey", "sync.davKey"),
    // 端到端加密的同步密码：同样属于敏感凭据，不进明文 JSON / 备份 / 云端
    ("sync", "e2eePass", "sync.e2eePass"),
];

/// 从 JSON 值中摘出敏感字段。`store(id, Some(值))` 表示保存，`store(id, None)` 表示删除
/// （用户清空该字段时触发）。字段不存在时不会调用 `store`（保持原有凭据不动）。
pub fn scrub_value<F: FnMut(&'static str, Option<&str>)>(v: &mut serde_json::Value, mut store: F) {
    let Some(prefs) = v.get_mut("prefs").and_then(|p| p.as_object_mut()) else {
        return;
    };
    for (section, field, id) in FIELDS {
        let Some(obj) = prefs.get_mut(section).and_then(|s| s.as_object_mut()) else {
            continue;
        };
        if let Some(val) = obj.remove(field) {
            let s = val.as_str().unwrap_or("").trim().to_string();
            if s.is_empty() {
                store(id, None);
            } else {
                store(id, Some(&s));
            }
        }
    }
}

/// 把凭据库里的敏感字段回填进 JSON（仅当该配置块已存在、且字段当前为空/缺失）。
pub fn hydrate_value<F: FnMut(&'static str) -> Option<String>>(v: &mut serde_json::Value, mut get: F) {
    let Some(prefs) = v.get_mut("prefs").and_then(|p| p.as_object_mut()) else {
        return;
    };
    for (section, field, id) in FIELDS {
        let Some(obj) = prefs.get_mut(section).and_then(|s| s.as_object_mut()) else {
            continue;
        };
        let cur = obj.get(field).and_then(|x| x.as_str()).unwrap_or("");
        if !cur.is_empty() {
            continue;
        }
        if let Some(sec) = get(id) {
            if !sec.is_empty() {
                obj.insert(field.to_string(), serde_json::Value::String(sec));
            }
        }
    }
}

/// 解析后的 JSON 是否仍含明文敏感字段（供 store::load 复用同一次解析结果）
pub fn value_has_plaintext_secret(v: &serde_json::Value) -> bool {
    let Some(prefs) = v.get("prefs").and_then(|p| p.as_object()) else {
        return false;
    };
    FIELDS.iter().any(|(section, field, _)| {
        prefs
            .get(*section)
            .and_then(|s| s.get(*field))
            .and_then(|x| x.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
    })
}

/// 未加密 JSON 中是否仍含明文敏感字段（用于旧版本升级时的迁移判断）
pub fn has_plaintext_secret(json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(json)
        .map(|v| value_has_plaintext_secret(&v))
        .unwrap_or(false)
}

/// 供 store::load 一次解析时直接读取系统凭据库
pub fn backend_get(id: &str, dir: &Path) -> Option<String> {
    backend::read(id, dir).ok().flatten()
}

pub(crate) type Change = (&'static str, Option<String>);

pub(crate) fn extract(v: &mut serde_json::Value) -> Vec<Change> {
    let mut ops = Vec::new();
    scrub_value(v, |id, value| ops.push((id, value.map(str::to_owned))));
    ops
}

fn write_checked(dir: &Path, id: &str, value: Option<&str>) -> Result<(), String> {
    match value {
        Some(v) => backend::set(id, v, dir)?,
        None => backend::delete(id, dir)?,
    }
    if backend::read(id, dir)?.as_deref() != value {
        return Err("本机凭据写入后无法核对，请检查凭据存储并重试".into());
    }
    Ok(())
}

// 在主文件临时副本和备份都已写好后执行。调用方持有写锁。
// 仅在主文件尚未替换时回退，避免目录同步失败导致新配置配上旧凭据。
pub(crate) fn publish(
    dir: &Path, changes: Vec<Change>, rename: impl FnOnce() -> std::io::Result<()>,
) -> std::io::Result<()> {
    let mut undo: Vec<Change> = Vec::new();
    let result = (|| {
        for (id, value) in changes {
            let old = backend::read(id, dir).map_err(std::io::Error::other)?;
            if old != value {
                undo.push((id, old));
                write_checked(dir, id, value.as_deref()).map_err(std::io::Error::other)?;
            }
        }
        rename()
    })();
    if let Err(err) = result {
        let mut failed = false;
        for (id, old) in undo.into_iter().rev() {
            if backend::read(id, dir).ok().as_ref() != Some(&old) {
                failed |= write_checked(dir, id, old.as_deref()).is_err();
            }
        }
        if failed {
            return Err(std::io::Error::other("保存失败，未能完整恢复旧凭据，请核对本机设置"));
        }
        return Err(err);
    }
    Ok(())
}

/// 便宜的明文密钥预筛（不做 JSON 解析）：字段名与配置块名同时出现才可能需要 scrub。
pub fn maybe_plaintext_secret(raw: &str) -> bool {
    FIELDS.iter().any(|(section, field, _)| {
        raw.contains(&format!("\"{field}\"")) && raw.contains(&format!("\"{section}\""))
    })
}

/// 读盘后：把系统凭据库中的敏感字段回填进 JSON。
pub fn hydrate(json: &str, dir: &Path) -> String {
    if json.trim() == "null" || json.trim().is_empty() {
        return json.to_string();
    }
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(json) else {
        return json.to_string();
    };
    hydrate_value(&mut v, |id| backend::read(id, dir).ok().flatten());
    serde_json::to_string(&v).unwrap_or_else(|_| json.to_string())
}

/// 旧版本文档迁移：把 `backups/` 里仍带明文密钥的历史备份清理掉（就地改写，保留其余内容）。
/// 只在发现当前数据文件仍含明文密钥时调用一次。
pub fn scrub_backup_files(dir: &Path) {
    let bdir = dir.join("backups");
    let Ok(rd) = std::fs::read_dir(&bdir) else { return };
    for ent in rd.flatten() {
        let p = ent.path();
        if !p.file_name().and_then(|n| n.to_str()).is_some_and(crate::store::disk::rolling_name) {
            continue;
        }
        let Ok(txt) = std::fs::read_to_string(&p) else { continue };
        let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        let mut changed = false;
        if let Some(prefs) = v.get_mut("prefs").and_then(|x| x.as_object_mut()) {
            for (section, field, _) in FIELDS {
                if let Some(obj) = prefs.get_mut(section).and_then(|x| x.as_object_mut()) {
                    if obj.remove(field).is_some() {
                        changed = true;
                    }
                }
            }
        }
        if changed {
            if let Ok(clean) = serde_json::to_string(&v) {
                let _ = crate::store::disk::replace(&p, clean.as_bytes());
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 后端实现
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod backend {
    use std::ffi::c_void;
    use std::path::Path;
    use std::ptr;
    use windows_sys::Win32::Foundation::ERROR_NOT_FOUND;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }
    fn target(id: &str) -> Vec<u16> {
        wide(&format!("com.inknote.app/{id}"))
    }

    pub fn read(id: &str, _dir: &Path) -> Result<Option<String>, String> {
        let t = target(id);
        let mut pcred: *mut CREDENTIALW = ptr::null_mut();
        unsafe {
            if CredReadW(t.as_ptr(), CRED_TYPE_GENERIC, 0, &mut pcred) == 0 {
                let e = std::io::Error::last_os_error();
                if e.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
                    return Ok(None);
                }
                return Err(format!("读取系统凭据失败：{e}"));
            }
            if pcred.is_null() {
                return Err("系统凭据返回无效".into());
            }
            let cred = &*pcred;
            let blob = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                &[][..]
            } else {
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
            };
            let out = String::from_utf8(blob.to_vec());
            CredFree(pcred as *const c_void);
            out.map(Some).map_err(|_| "系统凭据格式无效".to_owned())
        }
    }

    pub fn set(id: &str, val: &str, _dir: &Path) -> Result<(), String> {
        let mut t = target(id);
        let mut blob = val.as_bytes().to_vec();
        // Windows Credential Manager 单条凭据上限 2560 字节，留余量
        if blob.len() > 2400 {
            return Err("凭据内容过长，无法写入系统凭据库".into());
        }
        let mut cred: CREDENTIALW = unsafe { std::mem::zeroed() };
        cred.Type = CRED_TYPE_GENERIC;
        cred.TargetName = t.as_mut_ptr();
        cred.CredentialBlobSize = blob.len() as u32;
        cred.CredentialBlob = blob.as_mut_ptr();
        cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            return Err(format!(
                "写入系统凭据库失败: {}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn delete(id: &str, _dir: &Path) -> Result<(), String> {
        let t = target(id);
        let ok = unsafe { CredDeleteW(t.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok != 0 {
            return Ok(());
        }
        let e = std::io::Error::last_os_error();
        if e.raw_os_error() == Some(ERROR_NOT_FOUND as i32) {
            Ok(())
        } else {
            Err(format!("删除系统凭据失败: {e}"))
        }
    }
}

#[cfg(not(windows))]
mod backend {
    use std::path::{Path, PathBuf};

    /// 应用私有目录下的 secrets.json（Android 应用沙箱内，其他应用无权读取）
    fn file(dir: &Path) -> PathBuf {
        dir.join("secrets.json")
    }

    fn read_map(dir: &Path) -> Result<serde_json::Map<String, serde_json::Value>, String> {
        match std::fs::read(file(dir)) {
            Ok(data) => serde_json::from_slice(&data).map_err(|_| "本机凭据文件损坏，已停止覆盖".into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Default::default()),
            Err(e) => Err(format!("无法读取本机凭据文件：{e}")),
        }
    }

    fn write_map(dir: &Path, map: &serde_json::Map<String, serde_json::Value>) -> Result<(), String> {
        let _ = std::fs::create_dir_all(dir);
        let text = serde_json::to_vec(map).map_err(|e| e.to_string())?;
        // 与笔记写盘共用同目录临时文件和原子替换，避免重启时只剩临时凭据文件。
        crate::store::disk::replace(&file(dir), &text)
    }

    pub fn read(id: &str, dir: &Path) -> Result<Option<String>, String> {
        match read_map(dir)?.get(id) {
            Some(serde_json::Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err("本机凭据格式无效".into()),
            None => Ok(None),
        }
    }

    pub fn set(id: &str, val: &str, dir: &Path) -> Result<(), String> {
        let mut m = read_map(dir)?;
        if m.get(id).and_then(|v| v.as_str()) == Some(val) {
            return Ok(());
        }
        m.insert(id.to_string(), serde_json::Value::String(val.to_string()));
        write_map(dir, &m)
    }

    pub fn delete(id: &str, dir: &Path) -> Result<(), String> {
        let mut m = read_map(dir)?;
        if m.remove(id).is_some() {
            write_map(dir, &m)?;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 测试（用闭包注入假存储，不碰真实系统凭据库）
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    #[cfg(not(windows))]
    #[test]
    fn reload_keeps_separate_sync_credentials_and_switch() {
        let dir = std::env::temp_dir().join(format!("inknote-credential-reopen-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut db = json!({"prefs":{"sync":{"provider":"webdav","enabled":true,
            "davUser":"test","davKey":"mock-dav","e2eeOn":true,"e2eePass":"mock-pass"}}});
        publish(&dir, extract(&mut db), || Ok(())).unwrap();
        assert!(db["prefs"]["sync"].get("davKey").is_none());
        assert_eq!(db["prefs"]["sync"]["enabled"], true);
        hydrate_value(&mut db, |id| backend_get(id, &dir));
        assert_eq!(db["prefs"]["sync"]["davKey"], "mock-dav");
        assert_eq!(db["prefs"]["sync"]["e2eePass"], "mock-pass");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn rename_failure_restores_replaced_deleted_and_new_credentials() {
        let dir = std::env::temp_dir().join(format!("inknote-rollback-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut prior = json!({"prefs":{"sync":{"davKey":"old","key":"keep"}}});
        publish(&dir, extract(&mut prior), || Ok(())).unwrap();
        let mut db = json!({"prefs":{"sync":{"davKey":"new","key":"","e2eePass":"temporary"}}});
        assert!(publish(&dir, extract(&mut db), || Err(std::io::Error::other("rename"))).is_err());
        assert!(!value_has_plaintext_secret(&db));
        assert_eq!(backend_get("sync.davKey", &dir).as_deref(), Some("old"));
        assert_eq!(backend_get("sync.secretKey", &dir).as_deref(), Some("keep"));
        assert_eq!(backend_get("sync.e2eePass", &dir), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(not(windows))]
    #[test]
    fn corrupt_vault_is_never_overwritten_or_copied_to_notes() {
        let dir = std::env::temp_dir().join(format!("inknote-corrupt-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("secrets.json");
        std::fs::write(&file, b"{").unwrap();
        let mut db = json!({"prefs":{"sync":{"davKey":"mock-secret"}}});
        let error = publish(&dir, extract(&mut db), || panic!("unexpected publish")).unwrap_err();
        assert!(!error.to_string().contains("mock-secret"));
        assert!(!value_has_plaintext_secret(&db));
        assert_eq!(std::fs::read(&file).unwrap(), b"{");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn scrub_extracts_all_four_secrets_and_clears_fields() {
        let mut v = json!({
            "prefs": {
                "theme": "dark",
                "ai": { "baseUrl": "https://x/v1", "apiKey": "sk-1", "audioApiKey": "sk-2", "model": "m" },
                "sync": { "bucket": "b", "id": "AKID", "key": "cos-secret", "davKey": "dav-secret", "e2eePass": "sync-pass", "enabled": true }
            },
            "pages": { "p": { "title": "t" } }
        });
        let mut map: HashMap<String, Option<String>> = HashMap::new();
        scrub_value(&mut v, |id, val| {
            map.insert(id.to_string(), val.map(|s| s.to_string()));
        });
        assert_eq!(map["ai.apiKey"].as_deref(), Some("sk-1"));
        assert_eq!(map["ai.audioApiKey"].as_deref(), Some("sk-2"));
        assert_eq!(map["sync.secretKey"].as_deref(), Some("cos-secret"));
        assert_eq!(map["sync.davKey"].as_deref(), Some("dav-secret"));
        assert_eq!(map["sync.e2eePass"].as_deref(), Some("sync-pass"));
        let text = serde_json::to_string(&v).unwrap();
        assert!(!text.contains("sk-1") && !text.contains("cos-secret") && !text.contains("dav-secret") && !text.contains("sync-pass"));
        assert_eq!(v["prefs"]["ai"]["baseUrl"], "https://x/v1", "非敏感配置保留");
        assert_eq!(v["prefs"]["sync"]["bucket"], "b");
        assert_eq!(v["prefs"]["theme"], "dark");
    }

    #[test]
    fn empty_secret_means_delete_not_store() {
        let mut v = json!({ "prefs": { "ai": { "apiKey": "", "audioApiKey": "  " } } });
        let mut calls: Vec<(String, Option<String>)> = Vec::new();
        scrub_value(&mut v, |id, val| calls.push((id.to_string(), val.map(|s| s.to_string()))));
        assert_eq!(calls.len(), 2);
        assert!(calls.iter().all(|(_, v)| v.is_none()), "空值应触发删除凭据: {calls:?}");
    }

    #[test]
    fn absent_secret_field_does_not_touch_store() {
        let mut v = json!({ "prefs": { "ai": { "baseUrl": "u" }, "sync": { "bucket": "b" } } });
        let mut n = 0;
        scrub_value(&mut v, |_, _| n += 1);
        assert_eq!(n, 0, "字段不存在时不能误删已保存凭据");
    }

    #[test]
    fn hydrate_roundtrip_restores_secrets() {
        let orig = json!({
            "prefs": {
                "ai": { "apiKey": "sk-1", "audioApiKey": "sk-2", "baseUrl": "u" },
                "sync": { "key": "cos", "davKey": "dav", "e2eePass": "sp", "bucket": "b" }
            }
        });
        let mut stored: HashMap<String, String> = HashMap::new();
        let mut stripped = orig.clone();
        scrub_value(&mut stripped, |id, val| {
            match val {
                Some(s) => { stored.insert(id.to_string(), s.to_string()); }
                None => { stored.remove(id); }
            }
        });
        assert!(stored.len() == 5);
        // 模拟落盘后的 JSON：没有密钥
        let disk = serde_json::to_string(&stripped).unwrap();
        assert!(!disk.contains("sk-1"));
        let mut loaded: serde_json::Value = serde_json::from_str(&disk).unwrap();
        hydrate_value(&mut loaded, |id| stored.get(id).cloned());
        assert_eq!(loaded["prefs"]["ai"]["apiKey"], "sk-1");
        assert_eq!(loaded["prefs"]["ai"]["audioApiKey"], "sk-2");
        assert_eq!(loaded["prefs"]["sync"]["key"], "cos");
        assert_eq!(loaded["prefs"]["sync"]["davKey"], "dav");
        assert_eq!(loaded["prefs"]["sync"]["e2eePass"], "sp");
        assert_eq!(loaded["prefs"]["ai"]["baseUrl"], "u");
    }

    #[test]
    fn hydrate_does_not_create_missing_sections() {
        // 用户从没配置过 AI/同步：不要凭空造出 prefs.ai / prefs.sync
        let mut v = json!({ "prefs": { "theme": "light" } });
        let mut stored: HashMap<String, String> = HashMap::new();
        stored.insert("ai.apiKey".into(), "ghost".into());
        hydrate_value(&mut v, |id| stored.get(id).cloned());
        assert!(v["prefs"].get("ai").is_none());
    }

    #[test]
    fn has_plaintext_secret_detects_legacy_file() {
        assert!(has_plaintext_secret(r#"{"prefs":{"ai":{"apiKey":"sk-1"}}}"#));
        assert!(!has_plaintext_secret(r#"{"prefs":{"ai":{"baseUrl":"u","apiKey":""}}}"#));
        assert!(!has_plaintext_secret(r#"{"prefs":{"theme":"dark"}}"#));
        assert!(!has_plaintext_secret("null"));
    }
}
