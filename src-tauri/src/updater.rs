//! 应用内更新：检查 / 带进度下载 / 校验 / 换装重启
//! 更新包与 latest.json 都放在用户自己的 COS 桶里（inknote/update/），无需第三方服务器。

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter};

pub const UA: &str = "InkNote-Updater/1.0";

#[derive(Serialize, Deserialize, Clone)]
pub struct UpdateFile {
    /// 更新包完整下载地址（Gitee 附件 / 任意静态链接）
    pub url: String,
    pub size: i64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct UpdateManifest {
    pub version: String,
    #[serde(default)]
    pub notes: String,
    #[serde(rename = "publishedAt", default)]
    pub published_at: i64,
    pub files: std::collections::HashMap<String, UpdateFile>,
}

#[derive(Serialize)]
pub struct UpdateInfo {
    pub version: String,
    pub notes: String,
    pub file: UpdateFile,
    pub current: String,
}

pub fn platform_key() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "android"
    }
    #[cfg(not(target_os = "android"))]
    {
        "windows"
    }
}

/// 语义化比较：a 比 b 新则 true（按数字逐段比，段数不足按 0）
fn version_newer(a: &str, b: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> {
        s.split(['.', '-'])
            .filter_map(|x| x.trim().parse::<u64>().ok())
            .collect()
    };
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        if x != y {
            return x > y;
        }
    }
    false
}

/// 检查更新：抓取更新源清单（Gitee raw / 任意 HTTPS 静态地址）
fn finish_check(m: UpdateManifest) -> Result<Option<UpdateInfo>, String> {
    finish_check_from(m)
}

fn finish_check_from(m: UpdateManifest) -> Result<Option<UpdateInfo>, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    if !version_newer(&m.version, &current) {
        return Ok(None);
    }
    let file = m
        .files
        .get(platform_key())
        .cloned()
        .ok_or_else(|| format!("清单里没有 {} 平台的更新包", platform_key()))?;
    Ok(Some(UpdateInfo {
        version: m.version,
        notes: m.notes,
        file,
        current,
    }))
}

pub fn check(source: &str) -> Result<Option<UpdateInfo>, String> {
    let url = source.trim();
    if url.is_empty() {
        return Err("还没有配置更新源地址（设置 → 检查更新里可填 Gitee 地址）".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(8))
        .timeout_read(std::time::Duration::from_secs(30))
        .build();
    let resp = agent
        .get(url)
        .set("User-Agent", UA)
        .call()
        .map_err(|e| format!("访问更新源失败: {e}"))?;
    let mut bytes = Vec::new();
    resp.into_reader()
        .take(2 * 1024 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读取更新清单失败: {e}"))?;

    // Gitee 的 contents API 返回的是仓库文件描述（内容在 base64 的 content 字段里），
    // 先尝试直读清单，失败再按 API 响应解码。
    let manifest_json: Vec<u8> = match serde_json::from_slice::<UpdateManifest>(&bytes) {
        Ok(m) => return finish_check(m),
        Err(_) => {
            let v: serde_json::Value = serde_json::from_slice(&bytes)
                .map_err(|e| format!("更新清单解析失败: {e}"))?;
            let b64 = v.get("content").and_then(|c| c.as_str()).unwrap_or("");
            if b64.is_empty() {
                return Err("更新源返回的内容不是更新清单（缺少 content 字段）".into());
            }
            let cleaned: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
            base64::engine::general_purpose::STANDARD
                .decode(cleaned.as_bytes())
                .map_err(|e| format!("清单解码失败: {e}"))?
        }
    };
    let m: UpdateManifest =
        serde_json::from_slice(&manifest_json).map_err(|e| format!("更新清单解析失败: {e}"))?;
    finish_check_from(m)
}

pub fn download(url: &str, dest: &Path, progress: &dyn Fn(i64, i64)) -> Result<(), String> {
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout_read(std::time::Duration::from_secs(120))
        .build();
    let resp = agent
        .get(url)
        .set("User-Agent", UA)
        .call()
        .map_err(|e| format!("下载失败: {e}"))?;
    let total = resp
        .header("Content-Length")
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    let mut resp = resp.into_reader();

    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建更新目录失败: {e}"))?;
    }
    let mut file = std::fs::File::create(dest).map_err(|e| format!("创建更新文件失败: {e}"))?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut received: i64 = 0;
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| format!("下载中断: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|e| format!("写入失败: {e}"))?;
        received += n as i64;
        progress(received, if total > 0 { total } else { received });
    }
    file.flush().ok();
    Ok(())
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let mut f = std::fs::File::open(path).map_err(|e| format!("打开更新文件失败: {e}"))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取失败: {e}"))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

/// 下载 + 校验，返回落盘路径；进度通过 tauri 事件 update-progress 推给前端
pub fn download_and_verify(
    app: &AppHandle,
    file: &UpdateFile,
    file_name: &str,
) -> Result<PathBuf, String> {
    let dir = crate::data_dir(app)?.join("update");
    let dest = dir.join(file_name);
    let total = file.size;
    let last_pct = std::cell::Cell::new(-1i64);
    let app2 = app.clone();
    download(&file.url, &dest, &move |received, total| {
        let pct = if total > 0 { received * 100 / total } else { 0 };
        // 每 1% 推一次，避免事件风暴
        if pct != last_pct.get() {
            last_pct.set(pct);
            let _ = app2.emit(
                "update-progress",
                serde_json::json!({ "received": received, "total": total, "percent": pct }),
            );
        }
    })?;

    // 大小与哈希校验
    let actual = std::fs::metadata(&dest)
        .map_err(|e| format!("更新文件不存在: {e}"))?
        .len() as i64;
    if total > 0 && actual != total {
        let _ = std::fs::remove_file(&dest);
        return Err(format!("下载不完整（{actual}/{total} 字节），已清理，请重试"));
    }
    let got = sha256_of(&dest)?;
    if !file.sha256.is_empty() && got.to_lowercase() != file.sha256.to_lowercase() {
        let _ = std::fs::remove_file(&dest);
        return Err("更新文件校验失败（SHA-256 不匹配），已清理，请重试".into());
    }
    Ok(dest)
}

/// 应用更新
/// Windows：当前 exe 改名为 *.old.exe → 下载包顶替原位 → 启动新程序并退出（备份留作回滚）
/// 安卓：把 APK 交给系统安装器
pub fn apply(app: &AppHandle, downloaded: &Path) -> Result<(), String> {
    if !downloaded.exists() {
        return Err("更新文件不存在，请重新下载".into());
    }
    #[cfg(desktop)]
    {
        let cur = std::env::current_exe().map_err(|e| format!("定位当前程序失败: {e}"))?;
        let bak = cur.with_extension("old.exe");
        let _ = std::fs::remove_file(&bak);
        // 1) 把正在运行的程序改名（Windows 允许改名不允许覆盖）
        std::fs::rename(&cur, &bak).map_err(|e| format!("备份当前程序失败: {e}"))?;
        // 2) 安装新版本：同盘用 rename，跨盘用 copy（下载目录和应用可能不在同一磁盘）
        let installed = std::fs::rename(downloaded, &cur).or_else(|_| {
            std::fs::copy(downloaded, &cur).map(|_| {
                let _ = std::fs::remove_file(downloaded);
            })
        });
        if let Err(e) = installed {
            // 安装失败：把备份还原回去
            let _ = std::fs::rename(&bak, &cur);
            return Err(format!("安装新版本失败: {e}"));
        }
        // 3) 等旧进程完全退出、WebView2 数据目录锁释放后再启动（后台延时脚本，与本进程解耦）
        let cur_str = cur.to_string_lossy().to_string();
        // 隐藏的 powershell 延时启动：Start-Process 已在本机验证可靠；输出落盘备查
        let log = cur.with_file_name("relaunch.log").to_string_lossy().to_string();
        let ps = format!(
            "Start-Sleep -Seconds 5; Start-Process -FilePath '{cur}' -RedirectStandardError '{log}'",
            cur = cur_str,
            log = log
        );
        let spawned = {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                std::process::Command::new("powershell")
                    .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &ps])
                    .creation_flags(0x08000000)
                    .spawn()
            }
            #[cfg(not(windows))]
            {
                let script = format!(
                    "(sleep 5; exec '{}' >/dev/null 2>&1 &)",
                    cur_str.replace('\'', "'\\''")
                );
                std::process::Command::new("sh").arg("-c").arg(&script).spawn()
            }
        };
        if let Err(e) = spawned {
            let _ = std::fs::rename(&bak, &cur);
            return Err(format!("重启失败: {e}"));
        }
        std::process::exit(0);
    }
    #[cfg(not(desktop))]
    {
        // 前端在 Android 上直接调用 plugin:apk_install|install（FileProvider + 安装
        // Intent）。这里保留旧路径作为兜底，避免二进制调用方拿不到 install 插件。
        crate::open_external(app.clone(), downloaded.to_string_lossy().to_string())?;
        Ok(())
    }
}

/// 启动时清理上次更新留下的备份
pub fn cleanup_old() {
    #[cfg(desktop)]
    if let Ok(cur) = std::env::current_exe() {
        let _ = std::fs::remove_file(cur.with_extension("old.exe"));
    }
}

