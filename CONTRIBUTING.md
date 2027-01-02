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
# 保存、启动、附件、镜像、离线重试及两台设备同步回归测试
node --test tests/save_queue.mjs tests/startup.mjs tests/sync_merge.mjs tests/sync_session.mjs tests/attachments.mjs tests/mirror.mjs tests/offline_sync.mjs tests/tree_sync.mjs tests/reconnect.mjs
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

## 开发和发布基线

- 在唯一工作区的 main 上维护源码。origin 指向 GitHub 的 augustusu962995/moyun-notes。gitee 指向 one1eno/inknote，只镜像 main 到 main。旧目录留作归档，禁止在两份源码间来回覆盖。
- Gitee 的 master 单独维护旧版客户端使用的 update/latest.json 和安装包。发布目录仅用于分发。禁止使用镜像强推、推送全部标签或用源码替换 master。
- 发布前先获取并核对两个远端的分支及标签，确认不存在分叉。运行 node --test tests/save_queue.mjs、python tests/ui_smoke.py 和 Rust 单测，验证 Windows 退出保存和 Android 真机同步。构建时如 NDK 不支持中文路径，使用临时 ASCII 构建目录。
- 核对客户端版本号后，给构建所用的干净 main 提交创建附注标签 vX.Y.Z，推送 GitHub main 和该标签。Gitee 只推 main，源码标签在该仓库使用 source/vX.Y.Z，避免与安装包的 vX.Y.Z 冲突。已有标签绝不移动。
- 正式发布使用 tools/release_gitee.py。核对安装包版本和校验值，验证旧客户端可更新。发布后内置清单的变更单独提交，保留构建标签不变。历史安装包不自动删除。
