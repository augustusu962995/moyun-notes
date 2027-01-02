//! 同一进程内串行提交工作区。网络下载不持锁，提交前再读取本地版本。
use super::{content_hash, secrets, MAX_BACKUPS};
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex, MutexGuard};

static WRITER: Mutex<()> = Mutex::new(());
static NEXT: AtomicU64 = AtomicU64::new(0);
const DB: &str = "inknote.json";
const PART: &str = ".inknote-part-";

pub(super) fn lock() -> Result<MutexGuard<'static, ()>, String> {
    WRITER.lock().map_err(|_| "上次保存异常终止，请重新打开墨云笔记".to_owned())
}

fn stamp() -> String {
    format!("{}-{}-{:010}", chrono::Local::now().format("%Y%m%d-%H%M%S-%9f"),
            std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

// 必须在目标目录创建，确保替换不跨卷。失败时只清理自己的临时文件。
fn replace_with(
    target: &Path, data: &[u8],
    publish: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> io::Result<()> {
    let parent = target.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let temp = parent.join(format!("{PART}{}", stamp()));
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&temp)?;
    let written = f.write_all(data).and_then(|_| f.sync_all());
    drop(f);
    if let Err(e) = written.and_then(|_| publish(&temp, target)) {
        let _ = fs::remove_file(&temp);
        return Err(e);
    }
    // 文件已经可见，此后的同步失败不能声称已回滚。
    #[cfg(unix)]
    fs::File::open(parent).and_then(|d| d.sync_all()).map_err(|e| {
        io::Error::new(e.kind(), format!("替换已完成，但目录同步失败，请核对数据：{e}"))
    })?;
    Ok(())
}

pub(crate) fn replace(target: &Path, data: &[u8]) -> Result<(), String> {
    replace_with(target, data, |from, to| fs::rename(from, to))
        .map_err(|e| format!("保存 {} 失败：{e}", target.display()))
}

pub(super) fn validate(v: &Value) -> Result<(), String> {
    if !v["notebooks"].as_array().is_some_and(|a| a.iter().all(Value::is_object))
        || !(v["pages"].is_object() || v["pages"].is_array())
        || !(v["prefs"].is_null() || v["prefs"].is_object())
    {
        return Err("笔记数据结构不完整，已停止写入".into());
    }
    Ok(())
}

pub(crate) fn parse(data: &[u8]) -> Result<Value, String> {
    let v = serde_json::from_slice(data).map_err(|e| format!("笔记文件无法解析：{e}"))?;
    validate(&v)?;
    Ok(v)
}

fn read_main(dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let path = dir.join(DB);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查笔记文件：{e}")),
        Ok(m) if !m.is_file() => return Err("笔记路径不是普通文件".into()),
        Ok(_) => {}
    }
    fs::read(path).map(Some).map_err(|e| format!("读取笔记失败：{e}"))
}

// 轮转只处理程序生成的两种时间戳文件，不清理用户手工放入的 JSON。
pub(crate) fn rolling_name(name: &str) -> bool {
    let Some(stamp) = name.strip_prefix("inknote-").and_then(|s| s.strip_suffix(".json")) else {
        return false;
    };
    let fields: Vec<_> = stamp.split('-').collect();
    if !fields.iter().all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    match fields.as_slice() {
        [date, time, ms] => date.len() == 8 && time.len() == 6 && ms.len() == 3,
        [date, time, ns, _, seq] => date.len() == 8 && time.len() == 6 && ns.len() == 9 && seq.len() == 10,
        _ => false,
    }
}

fn snapshots(dir: &Path, backups: bool) -> Result<Vec<PathBuf>, String> {
    let folder = if backups { dir.join("backups") } else { dir.to_owned() };
    let mut found = Vec::new();
    for item in fs::read_dir(folder).map_err(|e| format!("无法检查备份目录：{e}"))? {
        let entry = item.map_err(|e| e.to_string())?;
        let name = entry.file_name();
        let n = name.to_string_lossy();
        let matched = if backups {
            rolling_name(&n)
        } else {
            n == "inknote.json.tmp" || n.starts_with(PART)
                || (n.starts_with("inknote-local-") && n.ends_with(".json"))
        };
        if matched && entry.file_type().map_err(|e| e.to_string())?.is_file() {
            found.push(entry.path());
        }
    }
    Ok(found)
}

// 仅全新工作区可返回 None。无法读取、主文件丢失但仍有快照时禁止初始化示例笔记。
pub(super) fn current(dir: &Path) -> Result<Option<Vec<u8>>, String> {
    let old = read_main(dir)?;
    if old.is_none() {
        let mut versions = fs::read_dir(dir.join("versions")).map_err(|e| e.to_string())?;
        if !snapshots(dir, false)?.is_empty() || !snapshots(dir, true)?.is_empty()
            || versions.next().is_some()
        {
            return Err("主文件缺失，检测到历史文件，请先核对备份".into());
        }
    }
    Ok(old)
}

// 调用方持有 WRITER，并已验证待保存的内容。备份失败则不提交主文件。
pub(super) fn commit(
    dir: &Path, data: &[u8], old: Option<&[u8]>, pull: bool, changes: Vec<secrets::Change>,
) -> Result<String, String> {
    let mut backup = String::new();
    if let Some(previous) = old {
        let mut v = parse(previous)?;
        let path = if pull {
            dir.join(format!("inknote-local-{}.json", stamp()))
        } else {
            dir.join("backups").join(format!("inknote-{}.json", stamp()))
        };
        // 纯脱敏，不允许备份旧值时把旧密钥写回本机凭据库。
        let mut changed = false;
        secrets::scrub_value(&mut v, |_, _| changed = true);
        let clean;
        let bytes = if changed {
            clean = serde_json::to_vec(&v).map_err(|e| e.to_string())?;
            clean.as_slice()
        } else {
            previous
        };
        replace(&path, bytes).map_err(|e| format!("备份失败，已取消替换主文件。{e}"))?;
        backup = path.to_string_lossy().into_owned();
    }
    replace_with(&dir.join(DB), data, |from, to| {
        secrets::publish(dir, changes, || fs::rename(from, to))
    }).map_err(|e| format!("保存主文件失败：{e}"))?;
    // 主文件提交成功后再轮转，保留独立的拉取前快照和用户自行放入的其他文件。
    if !pull && old.is_some() {
        if let Ok(mut files) = snapshots(dir, true) {
            files.sort();
            let extra = files.len().saturating_sub(MAX_BACKUPS);
            for path in files.into_iter().filter(|p| p.as_path() != Path::new(&backup)).take(extra) {
                let _ = fs::remove_file(path);
            }
        }
    }
    Ok(backup)
}

#[derive(Serialize)]
pub(crate) struct Recovery {
    name: String,
    pages: usize,
    token: String,
}

// 首次调用只预览。用户确认后重新扫描，主文件或快照有变化就停止。
pub(crate) fn recover(dir: &Path, approved: Option<&str>) -> Result<Recovery, String> {
    let _guard = lock()?;
    super::ensure_layout(dir)?;
    let old = read_main(dir)?;
    if old.as_deref().is_some_and(|b| parse(b).is_ok()) {
        return Err("主文件可读取，已阻止覆盖。请重新打开应用".into());
    }
    let mut files = snapshots(dir, false)?;
    files.extend(snapshots(dir, true)?);
    files.sort_by_cached_key(|p| (p.metadata().and_then(|m| m.modified()).ok(), p.clone()));
    for path in files.into_iter().rev() {
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(mut v) = parse(&bytes) else { continue };
        let pages = match &v["pages"] {
            Value::Object(m) => m.len(),
            Value::Array(a) => a.len(),
            _ => continue,
        };
        let name = path.strip_prefix(dir).unwrap_or(&path).to_string_lossy().into_owned();
        let before = old.as_deref().map(content_hash).unwrap_or_default();
        let token = format!("{}:{}:{}", before, content_hash(&bytes), name);
        if let Some(expected) = approved {
            if expected != token {
                return Err("文件已变化，请重启后重新核对备份".into());
            }
            if let Some(damaged) = &old {
                replace(&dir.join(format!("inknote-damaged-{}.bin", stamp())), damaged)?;
            }
            // 回退到较早的快照后，先由用户核对内容，再手动开启同步。
            if let Some(sync) = v.pointer_mut("/prefs/sync").and_then(Value::as_object_mut) {
                sync.insert("enabled".into(), Value::Bool(false));
            }
            replace(&dir.join(DB), &serde_json::to_vec(&v).map_err(|e| e.to_string())?)?;
        }
        return Ok(Recovery { name, pages, token });
    }
    Err("未找到可用快照，请保留工作区文件并检查其他备份".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store;

    const ORIGINAL: &str = r#"{"notebooks":[],"pages":{"p":{"id":"p","blocks":[]}},"prefs":{"theme":"dark"}}"#;
    const NEXT_DB: &str = r#"{"notebooks":[],"pages":{}}"#;

    struct Workspace(PathBuf);
    impl Workspace {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("inknote-test-{}", stamp()));
            fs::create_dir(&dir).unwrap();
            store::ensure_layout(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Workspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn replace_failure_leaves_the_original_and_removes_only_our_file() {
        let w = Workspace::new();
        let path = w.0.join(DB);
        fs::write(&path, ORIGINAL).unwrap();
        let old_temp = w.0.join("inknote.json.tmp");
        fs::write(&old_temp, "legacy").unwrap();
        let result = replace_with(&path, NEXT_DB.as_bytes(), |tmp, dest| {
            assert_eq!(fs::read_to_string(tmp).unwrap(), NEXT_DB);
            assert_eq!(fs::read_to_string(dest).unwrap(), ORIGINAL);
            Err(io::ErrorKind::PermissionDenied.into())
        });
        assert!(result.is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), ORIGINAL);
        assert_eq!(snapshots(&w.0, false).unwrap(), vec![old_temp]);
    }

    #[test]
    fn backup_failure_aborts_before_publishing() {
        let w = Workspace::new();
        let path = w.0.join(DB);
        fs::write(&path, ORIGINAL).unwrap();
        fs::remove_dir(w.0.join("backups")).unwrap();
        fs::write(w.0.join("backups"), "blocked").unwrap();
        assert!(commit(&w.0, NEXT_DB.as_bytes(), Some(ORIGINAL.as_bytes()), false, vec![]).is_err());
        assert_eq!(fs::read_to_string(path).unwrap(), ORIGINAL);
    }

    #[test]
    fn invalid_local_or_remote_data_cannot_replace_notes() {
        let w = Workspace::new();
        let path = w.0.join(DB);
        assert_eq!(store::load(&w.0).unwrap(), "null");
        store::save(&w.0, ORIGINAL).unwrap();
        for bad in ["", "{", "null", "{}", r#"{"notebooks":[],"pages":false}"#] {
            assert!(store::save(&w.0, bad).is_err());
            assert!(parse(bad.as_bytes()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), ORIGINAL);
        }
        fs::write(&path, "{").unwrap();
        assert!(store::load(&w.0).is_err());
        assert!(store::save(&w.0, NEXT_DB).is_err());
        assert!(store::save_parsed(&w.0, &mut parse(NEXT_DB.as_bytes()).unwrap(), None, true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{");
    }

    #[test]
    fn valid_primary_wins_and_missing_primary_requires_explicit_recovery() {
        let w = Workspace::new();
        fs::write(w.0.join(DB), NEXT_DB).unwrap();
        fs::write(w.0.join("inknote.json.tmp"), ORIGINAL).unwrap();
        assert_eq!(parse(store::load(&w.0).unwrap().as_bytes()).unwrap(), parse(NEXT_DB.as_bytes()).unwrap());
        assert!(recover(&w.0, None).is_err());
        fs::remove_file(w.0.join(DB)).unwrap();
        assert!(store::load(&w.0).is_err());
        let preview = recover(&w.0, None).unwrap();
        assert_eq!(preview.pages, 1);
        assert!(!w.0.join(DB).exists());
        assert!(recover(&w.0, Some("different")).is_err());
        recover(&w.0, Some(&preview.token)).unwrap();
        assert_eq!(parse(&fs::read(w.0.join(DB)).unwrap()).unwrap(), parse(ORIGINAL.as_bytes()).unwrap());
        assert!(w.0.join("inknote.json.tmp").exists());
    }

    #[test]
    fn recovery_skips_partial_files_preserves_corruption_and_pauses_sync() {
        let w = Workspace::new();
        let path = w.0.join(DB);
        let copy = w.0.join("backups/inknote-20261201-130000-123.json");
        let data = r#"{"notebooks":[],"pages":{},"prefs":{"sync":{"enabled":true}}}"#;
        fs::write(&copy, data).unwrap();
        fs::write(w.0.join(".inknote-part-123"), "{").unwrap();
        fs::write(&path, "corrupt").unwrap();
        let preview = recover(&w.0, None).unwrap();
        fs::write(&path, "changed").unwrap();
        assert!(recover(&w.0, Some(&preview.token)).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "changed");
        let preview = recover(&w.0, None).unwrap();
        recover(&w.0, Some(&preview.token)).unwrap();
        let v = parse(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(v["prefs"]["sync"]["enabled"], false);
        assert_eq!(fs::read_to_string(copy).unwrap(), data);
        let damaged = fs::read_dir(&w.0).unwrap().flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with("inknote-damaged-")).unwrap();
        assert_eq!(fs::read_to_string(damaged.path()).unwrap(), "changed");
    }

    #[test]
    fn pull_backup_is_redacted_and_keeps_non_secret_preferences() {
        let w = Workspace::new();
        let old = r#"{"notebooks":[],"pages":{},"prefs":{"theme":"dark","ai":{"apiKey":"mock-secret"}}}"#;
        fs::write(w.0.join(DB), old).unwrap();
        store::save_parsed(&w.0, &mut parse(NEXT_DB.as_bytes()).unwrap(), None, true).unwrap();
        let path = snapshots(&w.0, false).unwrap().pop().unwrap();
        assert!(!fs::read_to_string(&path).unwrap().contains("mock-secret"));
        let current = parse(&fs::read(path).unwrap()).unwrap();
        assert_eq!(current["prefs"]["theme"], "dark");
    }

    #[test]
    fn rotation_respects_user_files_and_preserves_the_previous_version() {
        let w = Workspace::new();
        let personal = w.0.join("backups/inknote-2026-personal.json");
        fs::write(&personal, "mine").unwrap();
        for n in 0..MAX_BACKUPS + 3 {
            let db = format!(r#"{{"notebooks":[],"pages":{{}},"n":{n}}}"#);
            store::save(&w.0, &db).unwrap();
        }
        assert_eq!(fs::read_to_string(personal).unwrap(), "mine");
        let files = snapshots(&w.0, true).unwrap();
        assert_eq!(files.len(), MAX_BACKUPS);
        assert!(files.iter().any(|p| {
            parse(&fs::read(p).unwrap()).unwrap()["n"].as_u64() == Some((MAX_BACKUPS + 1) as u64)
        }));
    }
}
