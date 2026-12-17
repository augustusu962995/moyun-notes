//! 部署验证：用本地保存的 COS 配置做真实连通性测试 + 推拉往返
//! 运行：cargo run --example cos_verify -- <数据目录>
use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let dir = args.get(1).cloned().unwrap_or_else(|| {
        std::env::var("APPDATA").unwrap() + "\\com.inknote.app"
    });
    let dir = Path::new(&dir);
    let cfg_path = dir.join("inknote.json");
    let raw = std::fs::read(&cfg_path).expect("读不到 inknote.json");
    let v: serde_json::Value = serde_json::from_slice(&raw).expect("解析失败");
    let sync = v["prefs"]["sync"].as_object().expect("没有 sync 配置");

    let cfg = inknote_lib::cos::CosCfg {
        bucket: sync["bucket"].as_str().unwrap().trim().to_string(),
        region: sync["region"].as_str().unwrap().trim().to_string(),
        secret_id: sync["id"].as_str().unwrap().trim().to_string(),
        secret_key: sync["key"].as_str().unwrap().trim().to_string(),
    };
    println!("bucket={} region={}", cfg.bucket, cfg.region);

    // 1) 探针：上传取回
    match inknote_lib::cos::test_config(&cfg) {
        Ok(msg) => println!("✔ {msg}"),
        Err(e) => {
            eprintln!("✘ 探针失败: {e}");
            std::process::exit(1);
        }
    }

    // 2) 真实推送（带 rev）
    let device = sync["device"].as_str().unwrap().to_string();
    let prev_rev = sync["rev"].as_i64().unwrap_or(0);
    match inknote_lib::cos::push_workspace(&cfg, dir, device, prev_rev, 0) {
        Ok(r) => println!("✔ 推送成功 rev={} 附件={} 主数据={} 字节", r.rev, r.uploaded_assets, r.db_bytes),
        Err(e) => {
            eprintln!("✘ 推送失败: {e}");
            std::process::exit(2);
        }
    }

    // 3) 读回 manifest 验证
    match inknote_lib::cos::check_remote(&cfg) {
        Ok(Some(m)) => println!("✔ 云端 manifest rev={} assets={}", m.rev, m.assets.len()),
        Ok(None) => println!("✘ 云端没有 manifest"),
        Err(e) => eprintln!("✘ 读取失败: {e}"),
    }
}
