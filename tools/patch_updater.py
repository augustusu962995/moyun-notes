# -*- coding: utf-8 -*-
# 用隐藏的 powershell 延时启动（Start-Process 在本机已验证可用），无需 bat/explorer
import io

p = r"D:/inknote/src-tauri/src/updater.rs"
s = io.open(p, encoding="utf-8").read()

old = '''        // 写一个批处理：延时 5 秒后启动新程序并把输出落盘（换装现场留存）
        let bat = cur.with_file_name("runner.bat");
        let bat_body = format!(
            "@echo off\\r\\nping -n 5 127.0.0.1 > nul\\r\\nstart \\"\\" \\"{cur_str}\\" > \\"{log}\\" 2>&1\\r\\n"
        );
        std::fs::write(&bat, bat_body).ok();
        let script = format!("start \\"\\" \\"{}\\"", bat.to_string_lossy());
        let spawned = {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                std::process::Command::new("explorer")
                    .arg(&bat)
                    .spawn()
            }'''
if old in s:
    # 第一版补丁已应用过，替换掉
    new = '''        // 隐藏的 powershell 延时启动：Start-Process 已在本机验证可靠；输出落盘备查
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
            }'''
    s = s.replace(old, new)
else:
    # 直接从原始 spawn 块替换
    orig = '''        let script = format!("ping -n 5 127.0.0.1 > nul & start \\"\\" \\"{cur_str}\\"");
        let spawned = {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                std::process::Command::new("cmd")
                    .args(["/C", &script])
                    .creation_flags(0x08000000)
                    .spawn()
            }'''
    assert orig in s, "original spawn block not found"
    new = '''        // 隐藏的 powershell 延时启动：Start-Process 已在本机验证可靠；输出落盘备查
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
            }'''
    s = s.replace(orig, new)

io.open(p, "w", encoding="utf-8").write(s)
print("powershell relaunch wired")
