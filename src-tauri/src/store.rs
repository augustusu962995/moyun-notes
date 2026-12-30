//! 工作区持久化：原子写入、滚动备份、附件去重、页面历史版本。

use crate::secrets;
use base64::Engine as _;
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
/// 旧版云端清单（没有内容哈希）才用「数据明显偏少」残缺闸；
/// 新格式清单（带 hash）改用内容指纹乐观锁，不再拿体积比较：
/// v1.3.64 把文字块内嵌图片迁移进 assets 后，主数据文件从数 MB 缩到几百 KB 是正常瘦身，
/// 继续按体积拦截会让每次启动都误判「本地数据偏少」→ 拉取 → 重载（闪一下、循环）。
/// 本机同步体量：主数据 + assets 目录内文件（图片资产化后主数据变小，但附件仍在本地）
pub fn local_sync_bytes(dir: &Path, db_len: usize) -> usize {
    let mut total = db_len as i64;
    if let Ok(rd) = std::fs::read_dir(dir.join("assets")) {
        for e in rd.flatten() {
            if let Ok(md) = e.metadata() {
                if md.is_file() {
                    total += md.len() as i64;
                }
            }
        }
    }
    total.max(0) as usize
}

pub fn legacy_size_guard(db_len: usize, remote_bytes: i64, remote_hash: &str) -> bool {
    remote_hash.is_empty() && remote_bytes > 0 && (db_len as i64) * 16 < remote_bytes * 10
}

pub fn sanitize_for_sync(db_bytes: &[u8]) -> Vec<u8> {
    let mut v: serde_json::Value = match serde_json::from_slice(db_bytes) {
        Ok(v) => v,
        Err(_) => return db_bytes.to_vec(),
    };
    // prefs 全部是设备私有设置（主题、语言、启动页、隐藏笔记本、主题/模板包、
    // AI 接口与 API Key、同步凭据等）：merge_on_pull 本来就一律以本地 prefs 为准，
    // 云端 prefs 不会被采用。若把它们算进上云内容与内容指纹，两台设备 prefs 不同
    // 就会导致哈希永不收敛，互相拉取→重载→再推，表现为待机时屏幕时不时闪一下。
    if let Some(obj) = v.as_object_mut() {
        obj.remove("prefs");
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

/* ---------------- 文字块内嵌 data:image 图片 → assets 资产（一次性迁移） ---------------- */

fn image_ext_for_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/bmp" | "image/x-ms-bmp" => Some("bmp"),
        "image/svg+xml" => Some("svg"),
        _ => None,
    }
}

/// 把 data:image/...;base64,xxx 解码写入 assets/ 并返回资产名（按内容去重）
fn data_url_to_asset(url: &str, dir: &Path) -> Option<String> {
    let rest = url.strip_prefix("data:")?;
    let semi = rest.find(';')?;
    let mime = &rest[..semi];
    let ext = image_ext_for_mime(mime)?;
    let after = &rest[semi + 1..];
    let marker = if after.len() >= 7 && after[..7].eq_ignore_ascii_case("base64,") { 7 } else { return None; };
    let b64: String = after[marker..].chars().filter(|c| !c.is_whitespace()).collect();
    if b64.is_empty() || b64.len() > 64 * 1024 * 1024 {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.as_bytes()).ok()?;
    if bytes.is_empty() || bytes.len() > 48 * 1024 * 1024 {
        return None;
    }
    put_asset(dir, &bytes, ext).ok()
}

/// 在单个 <img ...> 标签里找 src="data:image/..."，返回 (src 起点, 值起点, 值终点, 引号, 引号后位置)
fn find_data_src(tag: &str) -> Option<(usize, usize, usize, u8, usize)> {
    let bytes = tag.as_bytes();
    let mut from = 0;
    while let Some(rel) = tag[from..].find("src") {
        let at = from + rel;
        let prev_ok = at == 0 || matches!(bytes[at - 1], b' ' | b'\t' | b'\n' | b'\r' | b'/');
        if !prev_ok {
            from = at + 3;
            continue;
        }
        let mut k = at + 3;
        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
            k += 1;
        }
        if k >= bytes.len() || bytes[k] != b'=' {
            from = at + 3;
            continue;
        }
        k += 1;
        while k < bytes.len() && bytes[k].is_ascii_whitespace() {
            k += 1;
        }
        if k >= bytes.len() || (bytes[k] != b'"' && bytes[k] != b'\'') {
            from = at + 3;
            continue;
        }
        let q = bytes[k];
        let val_start = k + 1;
        let mut e = val_start;
        while e < bytes.len() && bytes[e] != q {
            e += 1;
        }
        if e >= bytes.len() {
            return None;
        }
        let val = &tag[val_start..e];
        if val.len() > 11 && val[..11].eq_ignore_ascii_case("data:image/") && val.to_ascii_lowercase().contains(";base64,") {
            return Some((at, val_start, e, q, e + 1));
        }
        from = e + 1;
    }
    None
}

/// 把 html 里的内嵌 base64 图片搬到 assets/，标签改写为 <img data-asset="...">（保留其余属性）
fn extract_inline_images(html: &str, dir: &Path, moved: &mut usize) -> Option<String> {
    if !html.contains("data:image/") {
        return None;
    }
    let mut out = String::with_capacity(html.len());
    let mut i = 0;
    let mut changed = false;
    while i < html.len() {
        let rest = &html[i..];
        let Some(rel) = rest.find("<img") else {
            out.push_str(rest);
            break;
        };
        let start = i + rel;
        out.push_str(&html[i..start]);
        let bytes = html.as_bytes();
        let mut j = start + 4;
        let mut quote: u8 = 0;
        while j < bytes.len() {
            let c = bytes[j];
            if quote != 0 {
                if c == quote {
                    quote = 0;
                }
            } else if c == b'"' || c == b'\'' {
                quote = c;
            } else if c == b'>' {
                break;
            }
            j += 1;
        }
        if j >= bytes.len() {
            out.push_str(&html[start..]);
            break;
        }
        let tag = &html[start..=j];
        let mut replaced = false;
        if let Some((src_at, val_start, val_end, _q, after_q)) = find_data_src(tag) {
            if let Some(asset) = data_url_to_asset(&tag[val_start..val_end], dir) {
                // 去掉整个 src="..." 属性（含前导空格），再把 data-asset 加在 <img 后
                let mut attr_start = src_at;
                while attr_start > 4 && matches!(bytes[start + attr_start - 1], b' ' | b'\t' | b'\n' | b'\r') {
                    attr_start -= 1;
                }
                // tag 内下标；把 <img 与 data-asset 拼接
                let mut rebuilt = String::with_capacity(tag.len());
                rebuilt.push_str("<img");
                rebuilt.push_str(&format!(" data-asset=\"{}\"", asset));
                rebuilt.push_str(&tag[4..attr_start]);
                rebuilt.push_str(&tag[after_q..]);
                out.push_str(&rebuilt);
                *moved += 1;
                changed = true;
                replaced = true;
            }
        }
        if !replaced {
            out.push_str(tag);
        }
        i = j + 1;
    }
    changed.then_some(out)
}

fn migrate_html_field(v: &mut serde_json::Value, dir: &Path, moved: &mut usize) {
    let Some(h) = v.get("html").and_then(|x| x.as_str()) else { return };
    if !h.contains("data:image/") {
        return;
    }
    if let Some(nh) = extract_inline_images(h, dir, moved) {
        if let Some(obj) = v.as_object_mut() {
            obj.insert("html".to_string(), serde_json::Value::String(nh));
        }
    }
}

/// 扫描整个数据库的所有文字/图文/文档块 html，把内嵌图片迁移到 assets/；返回迁移张数
pub fn migrate_inline_images(dir: &Path, v: &mut serde_json::Value) -> usize {
    let _ = ensure_layout(dir);
    let mut moved = 0usize;
    let Some(pages) = v.get_mut("pages").and_then(|p| p.as_object_mut()) else { return 0 };
    for (_pid, page) in pages.iter_mut() {
        let Some(blocks) = page.get_mut("blocks").and_then(|b| b.as_array_mut()) else { continue };
        for b in blocks.iter_mut() {
            migrate_html_field(b, dir, &mut moved);
            migrate_data_url_field(b, dir, &mut moved);
            if let Some(items) = b.get_mut("items").and_then(|x| x.as_array_mut()) {
                for it in items.iter_mut() {
                    migrate_html_field(it, dir, &mut moved);
                    migrate_data_url_field(it, dir, &mut moved);
                }
            }
        }
    }
    moved
}

/// 图片块 / 图文条目的 dataUrl 字段：能指向 assets/ 的资产文件时不再重复保存 base64 副本
fn migrate_data_url_field(v: &mut serde_json::Value, dir: &Path, moved: &mut usize) {
    let Some(du) = v.get("dataUrl").and_then(|x| x.as_str()).map(|s| s.to_string()) else { return };
    if !du.starts_with("data:image/") {
        return;
    }
    let existing = v
        .get("asset")
        .and_then(|x| x.as_str())
        .map(|s| !s.is_empty() && dir.join("assets").join(s).exists())
        .unwrap_or(false);
    if existing {
        if let Some(o) = v.as_object_mut() {
            o.remove("dataUrl");
            *moved += 1;
        }
        return;
    }
    if let Some(asset) = data_url_to_asset(&du, dir) {
        if let Some(o) = v.as_object_mut() {
            o.remove("dataUrl");
            o.insert("asset".to_string(), serde_json::Value::String(asset));
            *moved += 1;
        }
    }
}

/// 把保存内容写盘（滚动备份 + 临时文件原子替换）
fn write_disk(dir: &Path, content: &str) -> Result<(), String> {
    ensure_layout(dir)?;
    let file = dir.join("inknote.json");
    let tmp = dir.join("inknote.json.tmp");
    if file.exists() {
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
        let backup = dir.join("backups").join(format!("inknote-{stamp}.json"));
        let prev = std::fs::read_to_string(&file).unwrap_or_default();
        if !prev.is_empty() {
            if secrets::maybe_plaintext_secret(&prev) {
                // 旧文件仍含明文密钥：先清理再备份，避免密钥回流到 backups/
                let _ = std::fs::write(&backup, secrets::scrub(&prev, dir));
            } else {
                let _ = std::fs::copy(&file, &backup);
            }
        }
        rotate(&dir.join("backups"), MAX_BACKUPS, "json");
    }
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp).map_err(|e| format!("写入临时文件失败: {e}"))?;
        f.write_all(content.as_bytes()).map_err(|e| format!("写入失败: {e}"))?;
        f.flush().map_err(|e| format!("落盘失败: {e}"))?;
    }
    if file.exists() {
        let _ = std::fs::remove_file(&file);
    }
    std::fs::rename(&tmp, &file).map_err(|e| format!("替换数据文件失败: {e}"))?;
    Ok(())
}

/// 保存已解析的 JSON：单次解析路径（校验与密钥摘除共用同一个 Value），
/// 只有确实存在密钥字段时才重新序列化，否则直接写原始字符串。
pub fn save_parsed(dir: &Path, v: &mut serde_json::Value, original: Option<&str>) -> Result<(), String> {
    let touched = secrets::scrub_parsed(v, dir);
    match (touched, original) {
        (false, Some(raw)) => write_disk(dir, raw),
        _ => {
            let clean = serde_json::to_string(v).map_err(|e| format!("序列化失败: {e}"))?;
            write_disk(dir, &clean)
        }
    }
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
        // 内嵌 base64 图片迁移进 assets/：主数据文件可从数 MB 降到几十 KB，
        // 保存 / 镜像 / 搜索 / 云同步都不再搬运大字符串。仅首次发生。
        let moved = migrate_inline_images(dir, &mut v);
        if moved > 0 {
            if let Ok(clean) = serde_json::to_string(&v) {
                // 此时 v 尚未回填系统凭据库，写盘内容不含明文密钥（write_disk 仍会防御性 scrub）
                if secrets::maybe_plaintext_secret(&clean) {
                    let _ = save(dir, &clean);
                } else {
                    let _ = write_disk(dir, &clean);
                }
            }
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
    // 快速路径：没有出现密钥字段名时不解析不重排，直接写盘（大 JSON 保存的主要开销就在这里）
    if secrets::maybe_plaintext_secret(json) {
        let mut v: serde_json::Value = serde_json::from_str(json).map_err(|e| format!("数据格式非法: {e}"))?;
        return save_parsed(dir, &mut v, Some(json));
    }
    write_disk(dir, json)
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
    fn sanitize_strips_device_private_prefs() {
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
        assert!(out.get("prefs").is_none(), "设备私有 prefs 不上云、不参与内容指纹");
        assert_eq!(out["pages"]["p1"]["title"], "t");
        let text = String::from_utf8(sanitize_for_sync(&to_bytes(out.clone()))).unwrap();
        assert!(!text.contains("COS_SECRET") && !text.contains("sk-secret") && !text.contains("dav-secret"));

        // 两台设备笔记相同、本机设置不同：上云内容与指纹必须完全一致，避免互相拉取死循环
        let pc = json!({ "prefs": { "theme": "dark", "onboarded": true, "hiddenNotebooks": ["a"] },
            "pages": { "p1": { "id": "p1", "title": "t", "blocks": [] } } });
        let phone = json!({ "prefs": { "theme": "light", "onboarded": false, "mobileLaunch": "notebooks" },
            "pages": { "p1": { "id": "p1", "title": "t", "blocks": [] } } });
        let a = sanitize_for_sync(&to_bytes(pc.clone()));
        let b = sanitize_for_sync(&to_bytes(phone));
        assert_eq!(a, b);
        assert_eq!(content_hash(&a), content_hash(&b));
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

/// 增量写镜像：只写入/覆盖传入的文件（不重建整个 vault，适合只改了少数页面的常规保存）。
/// 路径校验规则与 write_mirror 一致；不删除未列出的旧文件（结构变化时前端会走全量 write_mirror）。
pub fn write_mirror_patch(dir: &Path, files: &[(String, String)]) -> Result<usize, String> {
    let vault = dir.join("mirror").join("vault");
    std::fs::create_dir_all(&vault).map_err(|e| format!("创建镜像目录失败: {e}"))?;
    let mut n = 0usize;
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
        let mut p = vault.clone();
        for c in &comps[..comps.len() - 1] {
            p.push(c);
        }
        std::fs::create_dir_all(&p).map_err(|e| format!("创建镜像子目录失败: {e}"))?;
        let fp = p.join(comps[comps.len() - 1]);
        let tmp = p.join(format!(".{}.tmp", comps[comps.len() - 1]));
        std::fs::write(&tmp, content).map_err(|e| format!("写入镜像文件失败({rel}): {e}"))?;
        if fp.exists() {
            let _ = std::fs::remove_file(&fp);
        }
        if std::fs::rename(&tmp, &fp).is_err() {
            std::fs::write(&fp, content).map_err(|e| format!("写入镜像文件失败({rel}): {e}"))?;
            let _ = std::fs::remove_file(&tmp);
        }
        n += 1;
    }
    Ok(n)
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

#[cfg(test)]
mod legacy_guard_tests {
    use super::legacy_size_guard;

    #[test]
    fn legacy_guard_blocks_only_hashless_manifests() {
        // 旧清单（无 hash）：本地 679KB vs 云端 4.6MB -> 拦截
        assert!(legacy_size_guard(679_000, 4_608_390, ""));
        // 新清单（有 hash）：图片资产化后主数据变小属正常，不再按体积拦截
        assert!(!legacy_size_guard(679_000, 4_608_390, "8dc96e4e6510"));
        // 旧清单但体积正常 / 远端为空 -> 放行
        assert!(!legacy_size_guard(1_000_000, 1_200_000, ""));
        assert!(!legacy_size_guard(679_000, 0, ""));
        assert!(legacy_size_guard(0, 4_608_390, "")); // 空数据配旧清单仍要拦
        assert!(!legacy_size_guard(0, 4_608_390, "hash123")); // 新清单交给哈希乐观锁
    }
}

#[cfg(test)]
mod perf_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn inline_data_image_migrates_to_asset_and_shrinks_html() {
        let dir = std::env::temp_dir().join(format!("inknote-inline-mig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let raw_bytes: Vec<u8> = vec![137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4, 5, 6, 7, 8];
        let b64 = base64::engine::general_purpose::STANDARD.encode(&raw_bytes);
        let html = format!("<div>hi</div><img src=\"data:image/png;base64,{}\" alt=\"\">", b64);
        let mut v = json!({
            "pages": {
                "p1": { "id": "p1", "blocks": [
                    { "id": "b1", "type": "text", "html": html },
                    { "id": "b2", "type": "combo", "html": "<div>x</div>", "items": [ { "html": format!("<img src='data:image/png;base64,{}'>", b64) } ] }
                ] }
            }
        });
        let moved = migrate_inline_images(&dir, &mut v);
        assert_eq!(moved, 2, "两处内嵌图片都应迁移");
        let h1 = v["pages"]["p1"]["blocks"][0]["html"].as_str().unwrap();
        assert!(!h1.contains("data:image/"), "html 不应再保留 base64");
        assert!(h1.contains("data-asset=\""), "应改写为 data-asset 引用");
        assert!(h1.contains("<div>hi</div>") && h1.contains("alt=\"\""), "其余内容与属性保持");
        assert!(h1.len() < 120, "html 应显著缩小，实际 {}", h1.len());
        let asset = v["pages"]["p1"]["blocks"][0]["html"]
            .as_str()
            .unwrap()
            .split("data-asset=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap()
            .to_string();
        let saved = std::fs::read(dir.join("assets").join(&asset)).unwrap();
        assert_eq!(saved, raw_bytes, "资产内容应解码还原原图字节");
        // 再次扫描不应重复迁移
        assert_eq!(migrate_inline_images(&dir, &mut v), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mirror_patch_writes_only_listed_and_keeps_others() {
        let dir = std::env::temp_dir().join(format!("inknote-mirror-patch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        write_mirror(&dir, &[("A/a.md".into(), "old a".into()), ("B/b.md".into(), "keep b".into())]).unwrap();
        let n = write_mirror_patch(&dir, &[("A/a.md".into(), "new a".into())]).unwrap();
        assert_eq!(n, 1);
        let vault = dir.join("mirror").join("vault");
        assert_eq!(std::fs::read_to_string(vault.join("A").join("a.md")).unwrap(), "new a");
        assert_eq!(std::fs::read_to_string(vault.join("B").join("b.md")).unwrap(), "keep b", "未列出的旧文件保留");
        assert!(write_mirror_patch(&dir, &[("../evil.txt".into(), "x".into())]).is_err());
        assert!(write_mirror_patch(&dir, &[("C:/evil.txt".into(), "x".into())]).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_fast_path_writes_without_reformatting() {
        let dir = std::env::temp_dir().join(format!("inknote-save-fast-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let raw = r#"{"prefs":{"theme":"light"},"pages":{}}"#;
        save(&dir, raw).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("inknote.json")).unwrap(), raw);
        // 第二次保存生成一份备份
        let raw2 = r#"{"prefs":{"theme":"dark"},"pages":{}}"#;
        save(&dir, raw2).unwrap();
        assert_eq!(std::fs::read_to_string(dir.join("inknote.json")).unwrap(), raw2);
        let backups: Vec<_> = std::fs::read_dir(dir.join("backups")).unwrap().flatten().collect();
        assert_eq!(backups.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
