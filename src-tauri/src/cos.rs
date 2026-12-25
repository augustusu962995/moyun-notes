//! 腾讯云对象存储（COS）同步后端
//!
//! 协议：COS XML API + 每次请求单独计算签名（sha1 / hmac-sha1）。
//! 对象布局（前缀 inknote/）：
//!   inknote/inknote.json   —— 笔记主数据
//!   inknote/manifest.json  —— {rev, device, updatedAt, assets:[..]}
//!   inknote/assets/<哈希名> —— 附件（内容寻址，天然去重）

use base64::Engine;
use std::io::Read;
use std::path::Path;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};

#[derive(Deserialize, Clone)]
pub struct CosCfg {
    pub bucket: String,
    pub region: String,
    #[serde(rename = "id")]
    pub secret_id: String,
    #[serde(rename = "key")]
    pub secret_key: String,
}

#[derive(Serialize, Debug)]
pub struct PushReport {
    pub rev: i64,
    pub uploaded_assets: usize,
    pub db_bytes: usize,
    /// 本次上传内容的内容哈希，前端记入本地 baseHash 供下次比对
    pub hash: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Manifest {
    pub rev: i64,
    pub device: String,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    pub assets: Vec<String>,
    /// 云端主数据字节数，用于识别"本地数据明显偏少"（rev 追平但内容旧的死锁）
    #[serde(rename = "dbBytes", default)]
    pub db_bytes: i64,
    /// 云端主数据的内容哈希（脱敏后），跨设备一致可比，取代不可比的 rev 判断新旧。
    /// 缺省为空串以兼容旧 manifest。
    #[serde(default)]
    pub hash: String,
    /// 端到端加密标记（空 = 明文同步），如 "aes-256-gcm-v1"
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub enc: String,
    /// 端到端加密盐（base64 16 字节）
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub salt: String,
    /// 同步密码校验值：不解密即可识别「同步密码输错/被更换」
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub pass_check: String,
}

fn hmac_sha1(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha1>::new_from_slice(key).expect("hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn sha1_hex(data: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(data);
    hex::encode(h.finalize())
}

impl CosCfg {
    pub(crate) fn host(&self) -> String {
        format!("{}.cos.{}.myqcloud.com", self.bucket.trim(), self.region.trim())
    }

    /// 签名：不携带任何 header / url 参数（官方允许的最小签名），
    /// 服务端按同样规则重算，完全避开头部值编码差异导致的 403
    pub(crate) fn auth(&self, method: &str, key: &str) -> String {
        let now = chrono::Utc::now().timestamp();
        let kt = format!("{};{}", now - 60, now + 600);
        let sign_key = hex::encode(hmac_sha1(self.secret_key.as_bytes(), kt.as_bytes()));
        // 四行：方法、路径、参数（空）、头部（空），每行以 \n 结尾
        let http_string = format!("{}\n/{}\n\n\n", method.to_lowercase(), key);
        // 与官方 SDK 一致：sha1\n{SignTime}\n{SHA1Hex(HttpString)}\n（时间只出现一次！）
        let sts = format!("sha1\n{}\n{}\n", kt, sha1_hex(http_string.as_bytes()));
        let sig = hex::encode(hmac_sha1(sign_key.as_bytes(), sts.as_bytes()));
        format!(
            "q-sign-algorithm=sha1&q-ak={}&q-sign-time={}&q-key-time={}&q-header-list=&q-url-param-list=&q-signature={}",
            self.secret_id, kt, kt, sig
        )
    }

    fn url_for(&self, key: &str) -> String {
        format!("https://{}/{}", self.host(), key)
    }
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(60))
        .timeout_write(std::time::Duration::from_secs(60))
        .build()
}

pub(crate) fn err_msg_pub(e: ureq::Error) -> String {
    err_msg(e)
}

fn err_msg(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(code, r) => {
            let body = r.into_string().unwrap_or_default();
            // 摘出服务器给的真实错误码，便于定位
            let code_tag = body
                .split("<Code>")
                .nth(1)
                .and_then(|x| x.split("</Code>").next())
                .unwrap_or("");
            let msg_tag = body
                .split("<Message>")
                .nth(1)
                .and_then(|x| x.split("</Message>").next())
                .unwrap_or("");
            let hint = match code_tag {
                "SignatureDoesNotMatch" => "（签名不匹配：SecretKey 不对或签名算法有误）",
                "InvalidAccessKeyId" => "（SecretId 不存在，检查是否复制完整）",
                "AccessDenied" => "（访问被拒：密钥无该桶权限）",
                "RequestTimeTooSkewed" => "（本机时间与腾讯云服务器偏差过大）",
                "NoSuchBucket" => "（桶不存在：检查 Bucket 名与地域）",
                _ => "",
            };
            if code_tag.is_empty() {
                format!("COS 返回 {}：{}", code, msg_tag)
            } else {
                format!("COS 返回 {} {}{}", code, code_tag, hint)
            }
        }
        ureq::Error::Transport(t) => format!("网络错误: {}", t),
        e => format!("请求失败: {}", e),
    }
}

/// 上传一个对象
pub fn put_object(cfg: &CosCfg, key: &str, data: &[u8]) -> Result<(), String> {
    let auth = cfg.auth("PUT", key);
    let r = agent()
        .put(&cfg.url_for(key))
        .set("Authorization", &auth)
        .set("Content-Type", "application/octet-stream")
        .send(data);
    match r {
        Ok(_) => Ok(()),
        Err(e) => Err(err_msg(e)),
    }
}

/// 下载一个对象；不存在返回 None
pub fn get_object(cfg: &CosCfg, key: &str) -> Result<Option<Vec<u8>>, String> {
    let auth = cfg.auth("GET", key);
    match agent().get(&cfg.url_for(key)).set("Authorization", &auth).call() {
        Ok(r) => {
            let mut buf = Vec::new();
            r.into_reader().take(64 * 1024 * 1024).read_to_end(&mut buf).map_err(|e| format!("读取响应失败: {e}"))?;
            Ok(Some(buf))
        }
        Err(ureq::Error::Status(404, _)) => Ok(None),
        Err(e) => Err(err_msg(e)),
    }
}

/// 探针：上传再取回一段随机内容，验证配置与签名
pub fn test_config(cfg: &CosCfg) -> Result<String, String> {
    let probe = format!("inknote-probe-{}", chrono::Utc::now().timestamp_millis());
    let key = "inknote/probe.txt";
    put_object(cfg, key, probe.as_bytes())?;
    let back = get_object(cfg, key)?.ok_or("探针上传后取不回来")?;
    let _ = put_object(cfg, key, b""); // 清理探针（留空对象不影响）
    if back == probe.as_bytes() {
        Ok(format!("连接成功：{}.cos.{}.myqcloud.com", cfg.bucket, cfg.region))
    } else {
        Err("取回内容不一致".into())
    }
}


/// 推送：主数据 + 新附件 + manifest
///
/// `base_hash` 是本地上次成功同步时记录的云端内容哈希，用作服务端乐观锁：
/// 若云端当前内容与 base_hash 不符，说明别的设备改过云端，直接覆盖会丢对方数据，
/// 此时拒绝上传、让前端先拉取合并。这是防「公司旧数据覆盖家里新数据」的最后一道防线。
pub fn push_workspace(
    cfg: &CosCfg,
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

    // 服务端安全闸：残缺闸 + 内容哈希乐观锁。
    // hash 跨设备一致可比，彻底取代不可比的本地 rev 计数器。
    // - 云端 hash 为空（旧 manifest）：无指纹可比，只保留残缺闸，平滑升级。
    // - 云端 hash 非空：只信内容哈希乐观锁；体积差不做拦截（图片资产化后主数据会合理变小）。
    // - 本地 base_hash 为空（首次上传）：放行。
    // - 两者都非空且不同：别的设备改过云端 → 拒绝，让前端先拉取合并。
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

    // 收集新附件（按修改时间增量）；首次切换到端到端加密时全部重新上传为密文
    let mut assets: Vec<String> = Vec::new();
    let asset_dir = dir.join("assets");
    let mut uploaded = 0usize;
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

    // manifest 用独占名避免并发覆盖（rev 单调递增）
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

    Ok(PushReport { rev, uploaded_assets: uploaded, db_bytes: db.len(), hash: sealed.hash })
}

/// 查询云端最新版本
pub fn check_remote(cfg: &CosCfg) -> Result<Option<Manifest>, String> {
    match get_object(cfg, "inknote/manifest.json")? {
        Some(b) => {
            let m: Manifest = serde_json::from_slice(&b).map_err(|e| format!("manifest 解析失败: {e}"))?;
            Ok(Some(m))
        }
        None => Ok(None),
    }
}

/// 拉取：先备份本地，再写入云端数据与缺失附件
#[derive(Serialize, Debug)]
pub struct PullReport {
    pub rev: i64,
    pub assets: usize,
    pub backup: String,
    /// 云端主数据内容哈希，前端记入 baseHash 作为下次上传的乐观锁基线
    pub hash: String,
}

pub fn pull_workspace(cfg: &CosCfg, dir: &Path, manifest: &Manifest, passphrase: &str) -> Result<PullReport, String> {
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
    // 注意：合并到本地的是「云端为基底 + 本地独有页」，内容可能与云端不同，
    // 但 baseHash 必须记云端原始内容的 hash——下次 push 前要跟云端当前 hash 比对，
    // 判断这期间有没有别的设备改过云端。合并后的内容推上去后，push 会返回新的 hash 再更新。
    Ok(PullReport { rev: manifest.rev, assets: got, backup, hash: manifest.hash.clone() })
}

/// base64 工具（给前端传探针数据用不到，保留给可能的调试命令）
pub fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}
