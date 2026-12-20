//! 工作区持久化：原子写入、滚动备份、附件去重、页面历史版本。

use crate::secrets;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const MAX_BACKUPS: usize = 20;
const MAX_VERSIONS: usize = 40;

/// 内容指纹：对同一份数据永远一致，可跨设备比较。
/// 不复用 rev——rev 是每台设备各自 +1 的本地计数器，两台设备可能停在相同数字，
/// 导致「云端 rev > 本地 rev」判断失效，公司设备误以为云端没更新而直接覆盖。
pub fn content_hash(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    hex::encode(h.finalize())
}

/// 上云前脱敏：移除本机私有的 AI 配置（尤其 API Key）与云同步凭据
/// （COS SecretId/SecretKey、WebDAV 账号密码）。只改动返回的字节，不动磁盘文件；
/// 拉取覆盖后前端会从本地恢复这些设置。
pub fn sanitize_for_sync(db_bytes: &[u8]) -> Vec<u8> {
    let mut v: serde_json::Value = match serde_json::from_slice(db_bytes) {
        Ok(v) => v,
        Err(_) => return db_bytes.to_vec(),
    };
    if let Some(prefs) = v.get_mut("prefs").and_then(|p| p.as_object_mut()) {
        // 整机/设备私有：AI 接口配置（含 API Key）与同步凭据（含 SecretKey/应用密码）一律不上云；
        // 主题、语言、默认位置等显示偏好仍照常随数据同步。
        prefs.remove("ai");
        prefs.remove("sync");
    }
    serde_json::to_vec(&v).unwrap_or_else(|_| db_bytes.to_vec())
}

/// 拉取时按页面合并：本地与云端各自的新内容都不丢。
/// 规则（以云端为基底）：
///   - 云端有、本地无的页面 → 保留云端（正常入库）
///   - 本地有、云端无的页面 → 补回本地（云端被别的设备覆盖掉的）
///   - 两边都有 → 取正文更「丰富」的一端（按 blocks 数 + 文本长度判定），
///     并把两端不同的 block 尽量合并，避免 A 设备写的段落被 B 设备整份冲掉。
/// prefs 合并：以本地为准（设备私有设置如隐藏笔记本、AI Key、默认位置不该被跨设备覆盖），
/// 但同步/rev 由调用方在落盘后单独对齐。
pub fn merge_on_pull(local_bytes: &[u8], cloud_bytes: &[u8]) -> Vec<u8> {
    let local: serde_json::Value = match serde_json::from_slice(local_bytes) {
        Ok(v) => v,
        Err(_) => return cloud_bytes.to_vec(),
    };
    let mut cloud: serde_json::Value = match serde_json::from_slice(cloud_bytes) {
        Ok(v) => v,
        Err(_) => return cloud_bytes.to_vec(),
    };

    fn block_id(b: &serde_json::Value) -> &str {
        b.get("id").and_then(|x| x.as_str()).unwrap_or("")
    }
    fn block_len(b: &serde_json::Value) -> usize {
        let h = b.get("html").or_else(|| b.get("text")).or_else(|| b.get("code")).and_then(|x| x.as_str()).map(|s| s.len()).unwrap_or(0);
        let items: usize = b
            .get("items")
            .and_then(|i| i.as_array())
            .map(|arr| arr.iter().map(|it| it.get("name").or_else(|| it.get("text")).and_then(|x| x.as_str()).map(|s| s.len()).unwrap_or(0)).sum())
            .unwrap_or(0);
        h + items
    }
    /// 同一页面里出现 id 相同的多个块时（历史上拉取合并按 html 去重导致同名块被追加），
    /// 只保留内容最完整的一份；否则前端按 id 删除块会把同名块一起删掉。
    fn dedupe_blocks(page: &mut serde_json::Value) -> bool {
        let Some(arr) = page.get_mut("blocks").and_then(|b| b.as_array_mut()) else { return false };
        let mut removed = false;
        let mut out: Vec<serde_json::Value> = Vec::with_capacity(arr.len());
        let mut idx: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for b in arr.drain(..) {
            let id = block_id(&b).to_string();
            if id.is_empty() {
                out.push(b);
                continue;
            }
            if let Some(&i) = idx.get(&id) {
                if block_len(&b) > block_len(&out[i]) {
                    out[i] = b;
                }
                removed = true;
            } else {
                idx.insert(id, out.len());
                out.push(b);
            }
        }
        *arr = out;
        removed
    }

    fn richness(v: &serde_json::Value) -> (usize, usize, u32) {
        let blocks = v.get("blocks").and_then(|b| b.as_array());
        let n = blocks.map(|b| b.len()).unwrap_or(0);
        let mut chars: usize = 0;
        let mut fmt: u32 = 0;
        if let Some(bs) = blocks {
            for b in bs {
                let h = b.get("html").or_else(|| b.get("text")).and_then(|x| x.as_str()).unwrap_or("");
                let at: usize = b
                    .get("items")
                    .and_then(|i| i.as_array())
                    .map(|arr| arr.iter().filter_map(|it| it.get("name").and_then(|n| n.as_str()).map(|s| s.len())).sum())
                    .unwrap_or(0);
                chars += h.len() + at;
                // 表格显示格式版本计入「丰富度」：两端正文一样长时优先保留已升级到新版的表格，
                // 避免拉取合并把本机升级好的 4 版表格又还原成旧的 3 版（反复触发迁移提示）。
                if b.get("type").and_then(|t| t.as_str()) == Some("table") {
                    fmt += b.get("displayFmtVer").and_then(|x| x.as_u64()).unwrap_or(0) as u32;
                }
            }
        }
        (n, chars, fmt)
    }

    // 收集页面为 map（兼容 dict 与 array 两种历史结构）
    fn collect_pages(v: &serde_json::Value) -> std::collections::HashMap<String, serde_json::Value> {
        let mut m = std::collections::HashMap::new();
        if let Some(obj) = v.get("pages").and_then(|p| p.as_object()) {
            for (k, val) in obj {
                m.insert(k.clone(), val.clone());
            }
        } else if let Some(arr) = v.get("pages").and_then(|p| p.as_array()) {
            for val in arr {
                if let Some(id) = val.get("id").and_then(|x| x.as_str()) {
                    m.insert(id.to_string(), val.clone());
                }
            }
        }
        m
    }

    let lp = collect_pages(&local);
    let mut cp = collect_pages(&cloud);
    let mut merged_any = false;
    for (id, lpage) in &lp {
        match cp.get(id) {
            None => {
                cp.insert(id.clone(), lpage.clone());
                merged_any = true;
            }
            Some(cpage) => {
                let lr = richness(lpage);
                let cr = richness(cpage);
                if lr > cr {
                    cp.insert(id.clone(), lpage.clone());
                    merged_any = true;
                } else if lr != (0, 0, 0) && cr != (0, 0, 0) && lr != cr {
                    // 两端都有实质内容但不同：以更丰富的一端为基底，把另一端独有的 block 追加进来
                    let mut base = if lr > cr { lpage.clone() } else { cpage.clone() };
                    let other = if lr > cr { cpage } else { lpage };
                    // 先清掉 base 自身已有的重复 id 块（历史合并遗留）
                    if dedupe_blocks(&mut base) {
                        merged_any = true;
                    }
                    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
                    let mut by_id: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
                    if let Some(bs) = base.get("blocks").and_then(|b| b.as_array()) {
                        for (i, b) in bs.iter().enumerate() {
                            let bid = block_id(b).to_string();
                            if !bid.is_empty() {
                                by_id.insert(bid, i);
                            }
                            if let Some(h) = b.get("html").or_else(|| b.get("text")).and_then(|x| x.as_str()) {
                                if !h.trim().is_empty() {
                                    seen.insert(h.to_string());
                                }
                            }
                        }
                    }
                    if let (Some(barr), Some(oarr)) = (
                        base.get_mut("blocks").and_then(|b| b.as_array_mut()),
                        other.get("blocks").and_then(|b| b.as_array()),
                    ) {
                        for b in oarr {
                            let h = b.get("html").or_else(|| b.get("text")).and_then(|x| x.as_str()).unwrap_or("");
                            if h.trim().is_empty() || seen.contains(h) {
                                continue;
                            }
                            let bid = block_id(b).to_string();
                            if !bid.is_empty() {
                                if let Some(&i) = by_id.get(&bid) {
                                    // 同一个块（同 id）两端内容不同：保留内容更完整的一份，绝不追加第二个同名块
                                    if block_len(b) > block_len(&barr[i]) {
                                        barr[i] = b.clone();
                                        merged_any = true;
                                    }
                                    seen.insert(h.to_string());
                                    continue;
                                }
                                by_id.insert(bid, barr.len());
                            }
                            barr.push(b.clone());
                            seen.insert(h.to_string());
                            merged_any = true;
                        }
                    }
                    cp.insert(id.clone(), base);
                }
            }
        }
    }

    // 所有页面（含未走合并分支的）都做一次同名块去重
    for page in cp.values_mut() {
        if dedupe_blocks(page) {
            merged_any = true;
        }
    }

    // 写回 pages（保持云端原有的结构形态）
    if cloud.get("pages").and_then(|p| p.as_object()).is_some() {
        if let Some(obj) = cloud.get_mut("pages").and_then(|p| p.as_object_mut()) {
            obj.clear();
            for (k, v) in &cp {
                obj.insert(k.clone(), v.clone());
            }
        }
    } else if cloud.get("pages").and_then(|p| p.as_array()).is_some() {
        let arr: Vec<serde_json::Value> = cp.into_values().collect();
        if let Some(a) = cloud.get_mut("pages").and_then(|p| p.as_array_mut()) {
            *a = arr;
        }
    }

    // prefs 用本地的：隐藏笔记本 / AI Key / 默认位置 / 启动页都是设备私有
    if let Some(lp) = local.get("prefs") {
        cloud["prefs"] = lp.clone();
    }

    if !merged_any {
        return cloud_bytes.to_vec();
    }
    serde_json::to_vec(&cloud).unwrap_or_else(|_| cloud_bytes.to_vec())
}

pub fn ensure_layout(dir: &Path) -> Result<(), String> {
    for sub in ["assets", "backups", "versions"] {
        std::fs::create_dir_all(dir.join(sub)).map_err(|e| format!("创建 {sub} 目录失败: {e}"))?;
    }
    Ok(())
}

pub fn load(dir: &Path) -> Result<String, String> {
    let file = dir.join("inknote.json");
    if !file.exists() {
        return Ok("null".into());
    }
    let raw = std::fs::read_to_string(&file).map_err(|e| format!("读取笔记数据失败: {e}"))?;
    // 一次解析同时完成两件事（数据 4MB+ 时不重复解析，缩短启动到首屏的等待）：
    //   1) 旧版本把密钥明文写在 inknote.json：发现后顺手清理 backups/ 里的明文（下次保存时迁移进系统凭据库）
    //   2) 从系统凭据库把密钥回填到内存 JSON（前端照常使用 prefs.ai.apiKey 等字段）
    if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&raw) {
        if secrets::value_has_plaintext_secret(&v) {
            secrets::scrub_backup_files(dir);
        }
        secrets::hydrate_value(&mut v, |id| secrets::backend_get(id, dir));
        return Ok(serde_json::to_string(&v).unwrap_or(raw));
    }
    if secrets::has_plaintext_secret(&raw) {
        secrets::scrub_backup_files(dir);
    }
    Ok(secrets::hydrate(&raw, dir))
}

pub fn save(dir: &Path, json: &str) -> Result<(), String> {
    ensure_layout(dir)?;
    // 落盘前把 AI Key / COS SecretKey / WebDAV 应用密码摘出写入系统凭据库（或应用私有凭据文件），
    // 磁盘上的 inknote.json 不再含明文密钥。
    let clean = secrets::scrub(json, dir);
    let file = dir.join("inknote.json");
    let tmp = dir.join("inknote.json.tmp");

    // 保留上一版用于回滚（滚动 20 份）
    if file.exists() {
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
        let backup = dir.join("backups").join(format!("inknote-{stamp}.json"));
        let prev = std::fs::read_to_string(&file).unwrap_or_default();
        if !prev.is_empty() && secrets::has_plaintext_secret(&prev) {
            // 旧文件仍含明文密钥：先清理再备份，避免密钥回流到 backups/
            let _ = std::fs::write(&backup, secrets::scrub(&prev, dir));
        } else {
            let _ = std::fs::copy(&file, &backup);
        }
        rotate(&dir.join("backups"), MAX_BACKUPS, "json");
    }

    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| format!("写入临时文件失败: {e}"))?;
        f.write_all(clean.as_bytes()).map_err(|e| format!("写入失败: {e}"))?;
        f.flush().map_err(|e| format!("落盘失败: {e}"))?;
    }
    // Windows 上 rename 覆盖需先移除目标
    if file.exists() {
        let _ = std::fs::remove_file(&file);
    }
    std::fs::rename(&tmp, &file).map_err(|e| format!("替换数据文件失败: {e}"))?;
    Ok(())
}

pub fn put_asset(dir: &Path, bytes: &[u8], ext: &str) -> Result<String, String> {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    let digest = hasher.finalize();
    let hex: String = digest.iter().take(10).map(|b| format!("{b:02x}")).collect();
    let ext = ext.trim_matches('.').to_lowercase();
    let name = if ext.is_empty() {
        hex
    } else {
        format!("{hex}.{ext}")
    };
    let path = dir.join("assets").join(&name);
    if !path.exists() {
        std::fs::write(&path, bytes).map_err(|e| format!("保存附件失败: {e}"))?;
    }
    Ok(name)
}

#[derive(Serialize)]
pub struct VersionMeta {
    pub ts: String,
    pub size: u64,
    pub label: String,
}

fn safe_id(id: &str) -> String {
    id.chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect()
}

pub fn save_version(dir: &Path, page_id: &str, json: &str) -> Result<(), String> {
    let vdir = dir.join("versions").join(safe_id(page_id));
    std::fs::create_dir_all(&vdir).map_err(|e| format!("创建版本目录失败: {e}"))?;
    let ts = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    std::fs::write(vdir.join(format!("{ts}.json")), json).map_err(|e| format!("保存历史版本失败: {e}"))?;
    rotate(&vdir, MAX_VERSIONS, "json");
    Ok(())
}

pub fn list_versions(dir: &Path, page_id: &str) -> Result<Vec<VersionMeta>, String> {
    let vdir = dir.join("versions").join(safe_id(page_id));
    let mut out = Vec::new();
    if !vdir.exists() {
        return Ok(out);
    }
    let rd = std::fs::read_dir(&vdir).map_err(|e| format!("读取版本目录失败: {e}"))?;
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let ts = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let label = chrono::NaiveDateTime::parse_from_str(&ts, "%Y%m%d-%H%M%S-%3f")
            .map(|d| d.format("%m-%d %H:%M:%S").to_string())
            .unwrap_or_else(|_| ts.clone());
        out.push(VersionMeta { ts, size, label });
    }
    out.sort_by(|a, b| b.ts.cmp(&a.ts));
    Ok(out)
}

pub fn read_version(dir: &Path, page_id: &str, ts: &str) -> Result<String, String> {
    let p = dir.join("versions").join(safe_id(page_id)).join(format!("{}.json", safe_id(ts)));
    std::fs::read_to_string(&p).map_err(|e| format!("读取历史版本失败: {e}"))
}

fn rotate(dir: &PathBuf, keep: usize, ext: &str) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some(ext))
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort();
    let drop_count = files.len() - keep;
    for p in files.into_iter().take(drop_count) {
        let _ = std::fs::remove_file(p);
    }
}


#[cfg(test)]
mod sync_tests {
    use super::*;
    use serde_json::json;

    fn to_bytes(v: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&v).unwrap()
    }

    fn from_bytes(b: &[u8]) -> serde_json::Value {
        serde_json::from_slice(b).unwrap()
    }

    #[test]
    fn sanitize_strips_ai_and_sync_secrets_only() {
        let db = json!({
            "prefs": {
                "theme": "dark",
                "lang": "en",
                "ai": { "baseUrl": "https://api.example.com/v1", "apiKey": "sk-secret" },
                "sync": { "enabled": true, "device": "dev_1", "bucket": "b", "id": "AKIDsecret", "key": "COS_SECRET", "davKey": "dav-secret" }
            },
            "pages": { "p1": { "id": "p1", "title": "t", "blocks": [] } }
        });
        let out = from_bytes(&sanitize_for_sync(&to_bytes(db)));
        assert!(out["prefs"].get("ai").is_none(), "AI 配置及 API Key 不能上云");
        assert!(out["prefs"].get("sync").is_none(), "同步凭据不能上云");
        assert_eq!(out["prefs"]["theme"], "dark");
        assert_eq!(out["prefs"]["lang"], "en");
        assert_eq!(out["pages"]["p1"]["title"], "t");
        let text = String::from_utf8(sanitize_for_sync(&to_bytes(out.clone()))).unwrap();
        assert!(!text.contains("COS_SECRET") && !text.contains("sk-secret") && !text.contains("dav-secret"));
    }

    #[test]
    fn content_hash_is_stable_and_sensitive() {
        let a = b"hello";
        let b = b"hello!";
        assert_eq!(content_hash(a), content_hash(a));
        assert_ne!(content_hash(a), content_hash(b));
        assert_eq!(content_hash(a).len(), 64);
    }

    #[test]
    fn merge_dedupes_same_block_id_keeping_richest() {
        let local = json!({
            "pages": { "p1": { "id": "p1", "title": "T", "blocks": [
                { "id": "b_same", "type": "text", "html": "old" },
                { "id": "b_local", "type": "text", "html": "local only content" }
            ] } },
            "prefs": { "theme": "light" }
        });
        let cloud = json!({
            "pages": { "p1": { "id": "p1", "title": "T", "blocks": [
                { "id": "b_same", "type": "text", "html": "a much longer updated html version with formatting" },
                { "id": "b_same", "type": "text", "html": "short duplicate" },
                { "id": "b_cloud", "type": "text", "html": "cloud only" }
            ] } },
            "prefs": { "theme": "dark" }
        });
        let merged = from_bytes(&merge_on_pull(&to_bytes(local), &to_bytes(cloud)));
        let blocks = merged["pages"]["p1"]["blocks"].as_array().unwrap();
        let ids: Vec<&str> = blocks.iter().map(|b| b["id"].as_str().unwrap()).collect();
        assert_eq!(ids.iter().filter(|x| **x == "b_same").count(), 1, "同 id 块必须去重为一条");
        assert_eq!(ids.iter().filter(|x| **x == "b_local").count(), 1, "本机独有块不能丢");
        assert_eq!(ids.iter().filter(|x| **x == "b_cloud").count(), 1, "云端独有块不能丢");
        let same = blocks.iter().find(|b| b["id"] == "b_same").unwrap();
        assert_eq!(same["html"], "a much longer updated html version with formatting");
        assert_eq!(merged["prefs"]["theme"], "light", "prefs 以本地设备为准");
    }

    #[test]
    fn merge_prefers_upgraded_table_format_version() {
        let local = json!({ "pages": { "p1": { "id": "p1", "title": "T", "blocks": [
            { "id": "b_t", "type": "table", "html": "<table>same</table>", "displayFmtVer": 4 },
            { "id": "b_x", "type": "text", "html": "x" }
        ] } }, "prefs": {} });
        let cloud = json!({ "pages": { "p1": { "id": "p1", "title": "T", "blocks": [
            { "id": "b_t", "type": "table", "html": "<table>same</table>", "displayFmtVer": 3 },
            { "id": "b_x", "type": "text", "html": "y" }
        ] } }, "prefs": {} });
        let merged = from_bytes(&merge_on_pull(&to_bytes(local), &to_bytes(cloud)));
        assert_eq!(merged["pages"]["p1"]["blocks"][0]["displayFmtVer"], 4, "同长度内容优先保留已升级的表格格式版本");
    }

    #[test]
    fn merge_preserves_pages_only_on_one_side() {
        let local = json!({ "pages": {
            "p_local": { "id": "p_local", "title": "L", "blocks": [{ "id": "a", "type": "text", "html": "L" }] }
        }, "prefs": {} });
        let cloud = json!({ "pages": {
            "p_cloud": { "id": "p_cloud", "title": "C", "blocks": [{ "id": "b", "type": "text", "html": "C" }] }
        }, "prefs": {} });
        let merged = from_bytes(&merge_on_pull(&to_bytes(local), &to_bytes(cloud)));
        assert!(merged["pages"].get("p_local").is_some());
        assert!(merged["pages"].get("p_cloud").is_some());
    }
}

/// 把前端生成的 Markdown 可读镜像原子写入 `<dir>/mirror/vault/`：
/// 先完整写入 `vault.new`，再整体替换 `vault`，任何一步失败都不会破坏上一份镜像。
/// 只接受 `/` 分隔的相对路径，拒绝 `..`、绝对路径、盘符与反斜杠。
pub fn write_mirror(dir: &Path, files: &[(String, String)]) -> Result<usize, String> {
    let mirror = dir.join("mirror");
    std::fs::create_dir_all(&mirror).map_err(|e| format!("创建镜像目录失败: {e}"))?;
    let next = mirror.join("vault.new");
    let cur = mirror.join("vault");
    let old = mirror.join("vault.old");
    if next.exists() {
        std::fs::remove_dir_all(&next).map_err(|e| format!("清理旧镜像临时目录失败: {e}"))?;
    }
    std::fs::create_dir_all(&next).map_err(|e| format!("创建镜像临时目录失败: {e}"))?;
    for (rel, content) in files {
        let comps: Vec<&str> = rel.split('/').collect();
        let bad = comps.is_empty()
            || comps.iter().any(|c| {
                c.is_empty()
                    || *c == "."
                    || *c == ".."
                    || c.contains('\\')
                    || c.contains(':')
                    || c.contains('\0')
                    || c.len() > 200
            });
        if bad {
            return Err(format!("镜像路径非法: {rel}"));
        }
        let mut p = next.clone();
        for c in &comps[..comps.len() - 1] {
            p.push(c);
        }
        std::fs::create_dir_all(&p).map_err(|e| format!("创建镜像子目录失败: {e}"))?;
        let fp = p.join(comps[comps.len() - 1]);
        std::fs::write(&fp, content).map_err(|e| format!("写入镜像文件失败({rel}): {e}"))?;
    }
    if old.exists() {
        let _ = std::fs::remove_dir_all(&old);
    }
    if cur.exists() {
        std::fs::rename(&cur, &old).map_err(|e| format!("替换旧镜像失败: {e}"))?;
    }
    if let Err(e) = std::fs::rename(&next, &cur) {
        let _ = std::fs::rename(&old, &cur);
        return Err(format!("启用新镜像失败: {e}"));
    }
    if old.exists() {
        let _ = std::fs::remove_dir_all(&old);
    }
    Ok(files.len())
}

#[cfg(test)]
mod mirror_tests {
    use super::*;

    #[test]
    fn write_mirror_writes_and_replaces_atomically() {
        let dir = std::env::temp_dir().join(format!("inknote-mirror-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let n = write_mirror(
            &dir,
            &[
                ("笔记本/分区/页面.md".into(), "# hi".into()),
                ("README.txt".into(), "r".into()),
            ],
        )
        .unwrap();
        assert_eq!(n, 2);
        let p = dir
            .join("mirror")
            .join("vault")
            .join("笔记本")
            .join("分区")
            .join("页面.md");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "# hi");
        // 再次写入应整体替换旧文件集合
        write_mirror(&dir, &[("新页面.md".into(), "# new".into())]).unwrap();
        assert!(!p.exists(), "旧页面镜像应被替换掉");
        assert_eq!(
            std::fs::read_to_string(dir.join("mirror").join("vault").join("新页面.md")).unwrap(),
            "# new"
        );
        // 路径穿越 / 盘符路径必须拒绝，且不能破坏上一份镜像
        assert!(write_mirror(&dir, &[("../evil.txt".into(), "x".into())]).is_err());
        assert!(write_mirror(
            &dir,
            &[
                ("ok.md".into(), "x".into()),
                ("C:/evil.txt".into(), "x".into())
            ]
        )
        .is_err());
        assert!(dir.join("mirror").join("vault").join("新页面.md").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
