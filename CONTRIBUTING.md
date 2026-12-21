# 贡献指南

感谢愿意参与墨云笔记（InkNote）！本项目使用 Rust（Tauri 2）+ 原生 HTML/CSS/JS（无打包器）。

## 本地开发

1. 安装 Rust 1.77+、Node 20+（若要打 Android 包，还需 Android SDK/NDK 与 JDK）。
2. 构建桌面版：`cd src-tauri && cargo build --release`，产物为 `src-tauri/target/release/inknote.exe`。
3. 构建 Android APK（需先有 `src-tauri/gen/android` 工程）：
   `node <npm-global>/@tauri-apps/cli/tauri.js android build --apk --target aarch64 --target armv7`
4. 前端预览：`cd ui && python -m http.server 8899`，用浏览器打开 `http://127.0.0.1:8899/index.html`（浏览器模式下数据存在 localStorage，方便调界面）。

## 提交前检查

```bash
# JS 语法
for f in ui/js/*.js; do node --check "$f"; done
# Rust 单测（同步合并/去重、表格星期、AI mock 等）
cd src-tauri && cargo test --lib
```

- 不要提交 `src-tauri/target/`、`src-tauri/gen/`、`node_modules/`、`tools/.gitee_token`、`tools/.github_token` 或任何 API Key / COS Secret / 用户数据。
- 改动 UI 时请用浏览器或真机验证关键路径（选中格式、弹窗对齐、同步提示），附截图更容易合并。
- 提交信息建议：`fix: 简述问题` / `feat: 简述功能` / `docs: ...`。

## 安全与隐私

请阅读 [SECURITY.md](SECURITY.md)。不要在 Issue / PR 中粘贴任何密钥、Token 或真实私有笔记数据。

## 目录

- `ui/`：前端界面（`index.html`、`css/`、`js/`、`fonts/`）
- `src-tauri/`：Rust 后端（Tauri 命令、存储、表格解析、COS/WebDAV 同步、AI 接口、更新器）
- `tools/`：发布与辅助脚本
- `docs/`：设计规范、方案文档
