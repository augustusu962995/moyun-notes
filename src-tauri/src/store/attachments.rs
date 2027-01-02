//! COS 与 WebDAV 共用的对象读取和附件传输。校验清单记录线上字节的摘要，
//! 开启加密时只记录密文摘要。旧清单没有该字段时仍允许下载。
use crate::{cos::Manifest, e2ee};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::Path;

const LIMIT: u64 = 64 * 1024 * 1024;

pub(crate) fn check_size(size: u64) -> Result<(), String> {
    if size > LIMIT {
        return Err("同步对象超过 64 MiB 上限，已停止本次同步".into());
    }
    Ok(())
}

fn read_bounded(input: impl Read, size: Option<u64>, limit: u64) -> Result<Vec<u8>, String> {
    if size.is_some_and(|n| n > limit) {
        return Err("同步对象超过大小上限，已停止本次同步".into());
    }
    let mut bytes = Vec::new();
    input.take(limit + 1).read_to_end(&mut bytes).map_err(|e| format!("读取同步对象失败：{e}"))?;
    let actual = bytes.len() as u64;
    if actual > limit {
        return Err("同步对象超过大小上限，已拒绝截断内容".into());
    }
    if size.is_some_and(|n| n != actual) {
        return Err("同步对象长度与声明不符，已拒绝不完整内容".into());
    }
    Ok(bytes)
}

pub(crate) fn response(r: ureq::Response) -> Result<Vec<u8>, String> {
    if r.status() == 206 {
        return Err("云端返回了部分文件，请检查同步服务".into());
    }
    let size = if r.header("Content-Encoding").is_none() {
        r.header("Content-Length").and_then(|s| s.parse::<u64>().ok())
    } else {
        None
    };
    if let Some(n) = size { check_size(n)?; }
    read_bounded(r.into_reader(), size, LIMIT)
}

pub(crate) struct Uploaded {
    pub names: Vec<String>,
    pub hashes: BTreeMap<String, String>,
    pub count: usize,
}

pub(crate) fn upload(
    dir: &Path, remote: Option<&Manifest>, since: i64, sealed: &e2ee::Sealed,
    mut put: impl FnMut(&str, &[u8]) -> Result<(), String>,
) -> Result<Uploaded, String> {
    check_size(sealed.blob.len() as u64)?;
    let assets = dir.join("assets");
    std::fs::create_dir_all(&assets).map_err(|e| format!("无法打开附件目录：{e}"))?;
    let mut files = std::fs::read_dir(assets)
        .and_then(|it| it.collect::<Result<Vec<_>, _>>())
        .map_err(|e| format!("读取附件目录失败：{e}"))?;
    files.sort_by_key(|e| e.file_name());
    let previous: HashSet<&str> = remote.into_iter()
        .flat_map(|r| r.assets.iter().map(String::as_str)).collect();
    let migrating = sealed.key.is_some() && remote.is_some_and(|r| r.enc.is_empty());
    let mut result = Uploaded { names: vec![], hashes: BTreeMap::new(), count: 0 };
    for f in files {
        if !f.file_type().map_err(|e| e.to_string())?.is_file() { continue; }
        let name = f.file_name().into_string().map_err(|_| "附件名称不是有效 UTF-8".to_owned())?;
        if name.starts_with(".inknote-part-") { continue; }
        let path = super::asset_path(dir, &name)?;
        let meta = f.metadata().map_err(|e| format!("无法检查附件 {name}：{e}"))?;
        let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64);
        let recent = mtime.map_or(true, |t| t > since.saturating_sub(5000));
        // 即使文件时间很旧，首次同步、云端缺项和切换加密也不能跳过。
        let known_hash = remote.and_then(|r| r.asset_hashes.get(&name));
        // 已记录的加密对象不能仅因下载后的时间戳变化就再次加密。
        // 重新加密会改变密文，若上传中断，原清单将无法验证云端对象。
        let reuse_cipher = sealed.key.is_some() && known_hash.is_some();
        if (recent && !reuse_cipher) || migrating || !previous.contains(name.as_str()) {
            check_size(meta.len()).map_err(|e| format!("{name}：{e}"))?;
            let file = std::fs::File::open(path).map_err(|e| format!("读取附件 {name} 失败：{e}"))?;
            let data = read_bounded(file, Some(meta.len()), LIMIT).map_err(|e| format!("{name}：{e}"))?;
            let payload = match &sealed.key {
                Some(k) => e2ee::encrypt(k, &data)?,
                None => data,
            };
            check_size(payload.len() as u64).map_err(|e| format!("{name}：{e}"))?;
            put(&format!("inknote/assets/{name}"), &payload)?;
            result.hashes.insert(name.clone(), super::content_hash(&payload));
            result.count += 1;
        } else if let Some(hash) = known_hash {
            result.hashes.insert(name.clone(), hash.clone());
        }
        result.names.push(name);
    }
    Ok(result)
}

pub(crate) fn download(
    dir: &Path, manifest: &Manifest, key: Option<&[u8; 32]>,
    mut get: impl FnMut(&str) -> Result<Option<Vec<u8>>, String>,
) -> Result<usize, String> {
    std::fs::create_dir_all(dir.join("assets")).map_err(|e| format!("创建附件目录失败：{e}"))?;
    let mut count = 0;
    for name in &manifest.assets {
        let path = super::asset_path(dir, name)?;
        if path.is_file() { continue; }
        let data = get(&format!("inknote/assets/{name}"))?
            .ok_or_else(|| format!("云端缺少附件 {name}，未替换本地笔记"))?;
        if let Some(hash) = manifest.asset_hashes.get(name) {
            if super::content_hash(&data) != hash.as_str() {
                return Err(format!("附件 {name} 完整性校验失败，未替换本地笔记"));
            }
        }
        let plain = match key {
            Some(k) if e2ee::is_encrypted(&data) => e2ee::decrypt(k, &data)
                .map_err(|e| format!("解密附件 {name} 失败：{e}"))?,
            Some(_) if manifest.asset_hashes.contains_key(name) => {
                return Err(format!("附件 {name} 缺少加密封装"));
            }
            _ => data,
        };
        super::disk::replace(&path, &plain)?;
        count += 1;
    }
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_truncation_and_accepts_exact_limit() {
        assert_eq!(read_bounded(&b"abcd"[..], Some(4), 4).unwrap(), b"abcd");
        assert!(read_bounded(&b"abcde"[..], None, 4).is_err());
        assert!(read_bounded(&b"ab"[..], Some(4), 4).is_err());
        assert!(check_size(LIMIT + 1).is_err());
    }

    #[test]
    fn upload_does_not_skip_missing_old_file_or_publish_temp_files() {
        let dir = std::env::temp_dir().join(format!("inknote-asset-upload-{}", std::process::id()));
        let assets = dir.join("assets");
        std::fs::create_dir_all(&assets).unwrap();
        std::fs::write(assets.join("old.bin"), b"old").unwrap();
        std::fs::write(assets.join(".inknote-part-test"), b"partial").unwrap();
        let sealed = e2ee::seal_for_push(b"{}", "", "", "", "", 0, "", "").unwrap();
        let mut m: Manifest = serde_json::from_str(
            r#"{"rev":1,"updatedAt":0,"device":"d","assets":[]}"#
        ).unwrap();
        let sent = upload(&dir, Some(&m), i64::MAX, &sealed, |path, bytes| {
            assert_eq!(path, "inknote/assets/old.bin");
            assert_eq!(bytes, b"old");
            Ok(())
        }).unwrap();
        assert_eq!(sent.count, 1);
        assert_eq!(sent.hashes["old.bin"], super::super::content_hash(b"old"));
        m.assets = sent.names;
        m.asset_hashes = sent.hashes;
        let reused = upload(&dir, Some(&m), i64::MAX, &sealed, |_, _| panic!("duplicate upload")).unwrap();
        assert_eq!(reused.hashes, m.asset_hashes);
        assert_eq!(reused.count, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn download_checks_hash_before_publish_and_accepts_legacy_manifest() {
        let dir = std::env::temp_dir().join(format!("inknote-asset-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let mut m: Manifest = serde_json::from_str(
            r#"{"rev":1,"updatedAt":0,"device":"d","assets":["doc.png"]}"#
        ).unwrap();
        assert!(m.asset_hashes.is_empty());
        m.asset_hashes.insert("doc.png".into(), super::super::content_hash(b"right"));
        assert!(download(&dir, &m, None, |_| Ok(Some(b"wrong".to_vec()))).is_err());
        assert!(!dir.join("assets/doc.png").exists());
        assert_eq!(download(&dir, &m, None, |_| Ok(Some(b"right".to_vec()))).unwrap(), 1);
        assert_eq!(std::fs::read(dir.join("assets/doc.png")).unwrap(), b"right");
        m.assets.push("legacy.bin".into());
        assert_eq!(download(&dir, &m, None, |_| Ok(Some(b"old".to_vec()))).unwrap(), 1);
        let _ = std::fs::remove_dir_all(dir);
    }
}
