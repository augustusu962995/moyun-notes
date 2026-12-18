//! 端到端加密（可选）同步载荷：
//! 笔记数据在离开本机前用 AES-256-GCM 加密，密钥由「同步密码」经 Argon2id 派生；
//! 云端只保存密文（`INKENC1 || nonce || ciphertext+tag`）与少量元数据（大小/时间/设备名/密文哈希）。
//!
//! 约定：
//! - 同步密码为空 = 旧的明文同步（行为完全不变）；
//! - 云端清单里 `enc` 非空、`salt` 为 base64(16 字节) 时表示已加密；
//! - 新设备/旧数据迁移：明文云端只有在「本机已与云端同步一致（base_hash == remote hash）」时才允许一键切换为加密；
//! - 旧版客户端无法解密加密后的云端，所以**启用前必须把所有设备升级到支持本模块的版本**。

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use sha2::{Digest, Sha256};

pub const MAGIC: &[u8; 7] = b"INKENC1";
pub const ENC_TAG: &str = "aes-256-gcm-v1";
pub const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;

pub fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

pub fn unb64(s: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(s.trim().as_bytes())
        .map_err(|e| format!("base64 解码失败: {e}"))
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    OsRng.fill_bytes(&mut buf);
    buf
}

/// 同步密码 → 32 字节密钥（Argon2id，m=19 MiB，t=2，p=1）
pub fn derive_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32], String> {
    let params = Params::new(19 * 1024, 2, 1, Some(32)).map_err(|e| format!("KDF 参数错误: {e}"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| format!("密钥派生失败: {e}"))?;
    Ok(key)
}

/// 加密：输出 `INKENC1 || nonce(12) || ciphertext || tag(16)`
pub fn encrypt(key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("初始化加密器失败: {e}"))?;
    let nonce = random_bytes(NONCE_LEN);
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce), plain)
        .map_err(|e| format!("加密失败: {e}"))?;
    let mut out = Vec::with_capacity(MAGIC.len() + NONCE_LEN + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn is_encrypted(blob: &[u8]) -> bool {
    blob.starts_with(MAGIC)
}

/// 同步密码校验值：存于云端 manifest，用于在不解密整份数据的前提下立刻识别「密码输错 / 被更换」
pub fn key_check(key: &[u8; 32]) -> String {
    let mut h = Sha256::new();
    h.update(b"inknote-pass-check:");
    h.update(key);
    hex::encode(h.finalize())
}

/// 解密；密码不对 / 数据被改 / 格式不对都会返回明确中文错误
pub fn decrypt(key: &[u8; 32], blob: &[u8]) -> Result<Vec<u8>, String> {
    if !is_encrypted(blob) {
        return Err("数据不是端到端加密格式（缺少 INKENC1 标记）".into());
    }
    if blob.len() < MAGIC.len() + NONCE_LEN + TAG_LEN {
        return Err("加密数据过短或已损坏".into());
    }
    let nonce = &blob[MAGIC.len()..MAGIC.len() + NONCE_LEN];
    let ct = &blob[MAGIC.len() + NONCE_LEN..];
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| format!("初始化解密器失败: {e}"))?;
    cipher
        .decrypt(Nonce::from_slice(nonce), ct)
        .map_err(|_| "解密失败：同步密码不对，或云端数据被篡改/损坏".to_string())
}

/// 推送前的加密封装结果
#[derive(Debug)]
pub struct Sealed {
    /// 真正上传到 `inknote.json` 的字节（加密或明文）
    pub blob: Vec<u8>,
    /// 云端内容指纹（加密时=密文的 SHA-256，仍用于乐观锁 baseHash 比对）
    pub hash: String,
    /// manifest 的 enc 标记（明文时为空串）
    pub enc: String,
    /// manifest 的 salt（base64 16B；明文时为空串）
    pub salt: String,
    /// manifest 的同步密码校验值（明文时为空串）
    pub pass_check: String,
    /// 加密密钥（用于加密本次上传的附件；明文时为 None）
    pub key: Option<[u8; 32]>,
}

/// 推送前决定加密方案。
/// `remote_*` 来自云端当前 manifest（没有则传空串 / 0）。
#[allow(clippy::too_many_arguments)]
pub fn seal_for_push(
    db_sanitized: &[u8],
    passphrase: &str,
    remote_enc: &str,
    remote_salt: &str,
    remote_check: &str,
    remote_bytes: i64,
    base_hash: &str,
    remote_hash: &str,
) -> Result<Sealed, String> {
    let pass = passphrase.trim();
    if pass.is_empty() {
        if !remote_enc.is_empty() {
            return Err(
                "云端数据已开启端到端加密：请在同步设置里勾选「端到端加密」并填写同步密码；否则拒绝用明文覆盖"
                    .into(),
            );
        }
        return Ok(Sealed {
            blob: db_sanitized.to_vec(),
            hash: crate::store::content_hash(db_sanitized),
            enc: String::new(),
            salt: String::new(),
            pass_check: String::new(),
            key: None,
        });
    }
    if remote_enc.is_empty() && remote_bytes > 0 {
        // 云端是旧的明文数据：只有本机已与云端同步一致时才允许切换为加密，否则先合并避免覆盖别的设备的新内容
        let in_sync = !remote_hash.is_empty() && base_hash == remote_hash;
        if !in_sync {
            return Err(
                "云端当前是未加密数据，且本机尚未与云端同步：请先点「立即下载」合并并上传一次，再开启端到端加密"
                    .into(),
            );
        }
    }
    let salt: Vec<u8> = if !remote_enc.is_empty() && !remote_salt.is_empty() {
        let s = unb64(remote_salt)?;
        if s.len() == SALT_LEN {
            s
        } else {
            random_bytes(SALT_LEN)
        }
    } else {
        random_bytes(SALT_LEN)
    };
    let key = derive_key(pass, &salt)?;
    // 云端之前已加密：立刻校验密码是否一致，避免用「打错的新密码」重加密正文、导致旧附件解不开
    if !remote_enc.is_empty() && !remote_check.is_empty() && key_check(&key) != remote_check {
        return Err("同步密码与云端不一致：请输入当初启用端到端加密时的同步密码（忘记则无法恢复云端数据）".into());
    }
    let blob = encrypt(&key, db_sanitized)?;
    let hash = crate::store::content_hash(&blob);
    Ok(Sealed {
        blob,
        hash,
        enc: ENC_TAG.to_string(),
        salt: b64(&salt),
        pass_check: key_check(&key),
        key: Some(key),
    })
}

/// 拉取时解开云端载荷：返回 (明文字节, 可选密钥用于解密附件)
pub fn open_pulled(
    blob: &[u8],
    manifest_enc: &str,
    manifest_salt: &str,
    manifest_check: &str,
    passphrase: &str,
) -> Result<(Vec<u8>, Option<[u8; 32]>), String> {
    if manifest_enc.is_empty() {
        return Ok((blob.to_vec(), None)); // 云端未加密（明文）
    }
    let pass = passphrase.trim();
    if pass.is_empty() {
        return Err("云端已开启端到端加密：请在同步设置里勾选「端到端加密」并填写同步密码后再下载".into());
    }
    if manifest_salt.trim().is_empty() {
        return Err("云端加密清单缺少 salt，无法解密".into());
    }
    let salt = unb64(manifest_salt)?;
    if salt.len() != SALT_LEN {
        return Err("云端加密 salt 长度异常，无法解密".into());
    }
    let key = derive_key(pass, &salt)?;
    if !manifest_check.is_empty() && key_check(&key) != manifest_check {
        return Err("同步密码不对（与云端记录的校验值不一致）".into());
    }
    let plain = decrypt(&key, blob)?;
    Ok((plain, Some(key)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key_for(pass: &str, salt: &[u8]) -> [u8; 32] {
        derive_key(pass, salt).unwrap()
    }

    #[test]
    fn encrypt_decrypt_roundtrip_and_overhead() {
        let key = key_for("correct horse battery staple", &[7u8; SALT_LEN]);
        let plain = br#"{"pages":{"p1":{"title":"\xe5\x8a\x9d\xe4\xb9\xa6"}}}"#;
        let blob = encrypt(&key, plain).unwrap();
        assert!(is_encrypted(&blob));
        assert_eq!(blob.len(), plain.len() + MAGIC.len() + NONCE_LEN + TAG_LEN);
        assert_eq!(decrypt(&key, &blob).unwrap(), plain);
        // 同样明文两次加密应因随机 nonce 得到不同密文
        let blob2 = encrypt(&key, plain).unwrap();
        assert_ne!(blob, blob2);
    }

    #[test]
    fn wrong_key_and_tamper_are_rejected() {
        let salt = [3u8; SALT_LEN];
        let k1 = key_for("pass-one", &salt);
        let k2 = key_for("pass-two", &salt);
        let blob = encrypt(&k1, b"secret notes").unwrap();
        let err = decrypt(&k2, &blob).unwrap_err();
        assert!(err.contains("同步密码不对"), "{err}");
        let mut tampered = blob.clone();
        let n = tampered.len();
        tampered[n - 1] ^= 0xFF;
        assert!(decrypt(&k1, &tampered).is_err());
        assert!(decrypt(&k1, b"not encrypted").is_err());
    }

    #[test]
    fn derive_key_is_deterministic_and_salt_sensitive() {
        let a = key_for("pw", &[1u8; SALT_LEN]);
        let b = key_for("pw", &[1u8; SALT_LEN]);
        let c = key_for("pw", &[2u8; SALT_LEN]);
        let d = key_for("pw2", &[1u8; SALT_LEN]);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, d);
    }

    #[test]
    fn seal_plaintext_when_no_passphrase() {
        let db = br#"{"prefs":{},"pages":{}}"#;
        let s = seal_for_push(db, "", "", "", "", 0, "", "").unwrap();
        assert!(s.enc.is_empty() && s.salt.is_empty() && s.key.is_none() && s.pass_check.is_empty());
        assert_eq!(s.blob, db);
        assert_eq!(s.hash, crate::store::content_hash(db));
        // 云端已加密时，空密码推送必须被拒绝（防明文覆盖密文）
        let err = seal_for_push(db, "", ENC_TAG, "c2FsdA==", "check", 100, "base", "remote").unwrap_err();
        assert!(err.contains("拒绝用明文覆盖"), "{err}");
    }

    #[test]
    fn seal_encrypted_hides_plaintext_and_reuses_salt() {
        let db = br#"{"pages":{"p1":{"title":"TOP-SECRET-MARKER","blocks":[]}}}"#;
        // 云端不存在 → 首次加密，生成新 salt
        let s1 = seal_for_push(db, "my-pass", "", "", "", 0, "", "").unwrap();
        assert_eq!(s1.enc, ENC_TAG);
        assert!(s1.key.is_some());
        assert!(is_encrypted(&s1.blob));
        assert!(!s1.blob.windows(17).any(|w| w == b"TOP-SECRET-MARKER"));
        assert_eq!(s1.hash, crate::store::content_hash(&s1.blob));
        assert!(!s1.pass_check.is_empty());
        // 同密码 + 云端已有 salt → 复用 salt，能被同一密码解开
        let s2 = seal_for_push(db, "my-pass", &s1.enc, &s1.salt, &s1.pass_check, s1.blob.len() as i64, &s1.hash, &s1.hash).unwrap();
        assert_eq!(s2.salt, s1.salt, "已加密云端必须复用原 salt");
        assert_eq!(s2.pass_check, s1.pass_check);
        let (plain, key) = open_pulled(&s2.blob, ENC_TAG, &s2.salt, &s2.pass_check, "my-pass").unwrap();
        assert_eq!(plain, db);
        assert!(key.is_some());
        // 错误同步密码：open_pulled 一步就报「密码不对」；seal（推送时）也拒绝，防止把旧附件锁死
        let err = open_pulled(&s2.blob, ENC_TAG, &s2.salt, &s2.pass_check, "bad-pass").unwrap_err();
        assert!(err.contains("同步密码不对") || err.contains("解密失败"), "{err}");
        let perr = seal_for_push(db, "bad-pass", &s1.enc, &s1.salt, &s1.pass_check, s1.blob.len() as i64, &s1.hash, &s1.hash).unwrap_err();
        assert!(perr.contains("同步密码与云端不一致"), "{perr}");
        // 没有校验值的旧密文清单：靠解密本身失败来兜底
        let err2 = open_pulled(&s2.blob, ENC_TAG, &s2.salt, "", "bad-pass").unwrap_err();
        assert!(err2.contains("解密失败"), "{err2}");
    }

    #[test]
    fn plaintext_to_encrypted_migration_requires_synced_baseline() {
        let db = br#"{"pages":{}}"#;
        let remote_hash = "remote-plain-hash";
        // 本机基线不等于云端明文指纹 → 拒绝切换，提示先下载合并
        let err = seal_for_push(db, "pw", "", "", "", 500, "other-base", remote_hash).unwrap_err();
        assert!(err.contains("尚未与云端同步"), "{err}");
        // 本机基线 == 云端明文指纹 → 允许切换并生成新 salt
        let ok = seal_for_push(db, "pw", "", "", "", 500, remote_hash, remote_hash).unwrap();
        assert_eq!(ok.enc, ENC_TAG);
        assert!(!ok.salt.is_empty());
        assert!(is_encrypted(&ok.blob));
    }

    #[test]
    fn open_pulled_handles_plaintext_and_missing_passphrase() {
        let raw = br#"{"pages":{}}"#;
        let (p, k) = open_pulled(raw, "", "", "", "").unwrap();
        assert_eq!(p, raw);
        assert!(k.is_none());
        // 云端已加密但本机没填同步密码
        let err = open_pulled(raw, ENC_TAG, "c2FsdA==", "", "").unwrap_err();
        assert!(err.contains("请") && err.contains("同步密码"), "{err}");
        // salt 缺失或非法
        let e2 = open_pulled(raw, ENC_TAG, "", "", "pw").unwrap_err();
        assert!(e2.contains("salt"), "{e2}");
    }
}
