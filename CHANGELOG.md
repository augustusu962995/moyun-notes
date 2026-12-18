# 更新日志

## 未发布

- 安全加固：`tauri.conf.json` 启用严格 CSP（禁止远程脚本与远程请求，仅允许本地资源、`data:`/`blob:` 媒体与 Tauri IPC）；WebView2 启动参数移除 `--no-sandbox` 与 `SmartScreenProtection` 关闭项，仅保留本机兼容所需的 `--disable-gpu`。本机实测：沙箱开启时 WebView2 窗口空白，需显式降级 `INKNOTE_NO_SANDBOX=1`（追加 `--no-sandbox` 并在数据目录写入 `webview-nosandbox.flag` 记住该机器，之后双击 exe 自动生效；`INKNOTE_NO_SANDBOX=0` 可清除标记恢复默认沙箱）；默认配置仍保留沙箱开启。
- 凭据加密存储：AI API Key（含独立语音 Key）、COS SecretKey、WebDAV 应用密码不再明文写进 `inknote.json` 和备份。Windows 存入系统凭据管理器（`secrets.rs`），其它平台/Android 写入应用私有 `secrets.json`；旧数据首次保存自动迁移并清理历史备份里的明文；设置页密钥框不回显（留空不修改，可显式清除）。
- 格式栏瘦身：31 个按钮收敛为 8 个常驻按钮 + 2 个下拉 + 「⋯ 更多」分组面板（文字 / 段落 / 插入），31 项功能全部保留，面板内命令执行后自动收起；手机端同步生效。
- 小窗口适配：窗口最小尺寸 1080×660 → 860×420；641–1100px 宽度下侧栏与页面列表改为可开关的覆盖式抽屉（工具栏新增开关；点遮罩 / Esc / 选页自动收起）。
- 数据可读性：每次保存后自动生成 Markdown 可读镜像 `%APPDATA%\com.inknote.app\mirror\vault\<笔记本>\<分区>\<页面>.md`（同名 `.ink.json` 保留块结构），整体原子替换，不依赖本软件即可阅读；格式说明见 `docs/DATA-FORMAT.md`。
- 测试：Rust 单测新增凭据摘除/回填/迁移检测与镜像原子写入/路径穿越拒绝（共 18 项）；UI 冒烟测试改为校验「常驻 ≤10 按钮 + 31 项命令全部可达 + 900×560 抽屉开关」。
- 项目转为**闭源专有软件**：GitHub 源码仓库 `augustusu962995/moyun-notes` 设为私有；`LICENSE` 由 MIT 改为专有许可；移除公开的 `CONTRIBUTING.md` 与 Issue 模板；`SECURITY.md`、README 同步改为闭源口径。
- Gitee `one1eno/inknote` 保持**公开的纯发布仓库**（仅 `update/latest.json` 与安装包附件，原本就不含源码），并更新其 README 与许可说明为闭源口径，确保已有设备的应用内自动更新继续可用。
- 历史说明：v1.3.50 及更早版本曾以 MIT 发布，已分发副本的 MIT 授权无法撤回；自本条目之后发布的版本不再开源。

## v1.3.50

- 安全：云端上传脱敏现在同时剥离 `prefs.ai`（AI 配置）与 `prefs.sync`（COS/WebDAV 账号密钥），同步凭据不再进入云端 `inknote.json`。
- 语音识别支持独立「语音接口地址 / 语音 Key」，可接与对话/识图不同的服务商（如 Groq Whisper 等）；404/401 时给出明确配置提示。
- 补充 Rust 单元测试：同步合并（同 id 块去重、双端独有页/块保留、表格格式版本优先）、脱敏、内容指纹；GitHub Actions CI（JS 语法 / Python 语法 / Rust 单测 / 版本一致性）。
- 开源配套：CONTRIBUTING、SECURITY、CHANGELOG、Issue 模板、README 已知限制；GitHub 仓库更名为 `moyun-notes`。

## v1.3.49

- 修复「显示的笔记本」弹窗错位（补齐列表 flex 行样式）。
- Gitee 发布只保留最新 1 个 release；GitHub 开源（MIT）。

## v1.3.48

- 自动拉取防循环保护（10 秒内重复拉取暂停 60 秒）；合并优先保留新版表格格式；应急清空云端 manifest 指纹。

## v1.3.47

- 新增 AI 识别：截图/聊天截图分析、语音/录音转文字；设置新增识图模型/语音模型；云同步弹窗新增本地/云端比对卡片。

## v1.3.46

- 格式栏按钮在无选区时全部可用（整块应用/光标插入）；清除格式、多行排序修复；复制降级。

## v1.3.45

- 修复重复块 id 导致的内容重叠与删一全没；Rust 合并按 block id 去重。

## v1.3.44

- 修复拉取返回空 hash 导致手机/旧电脑无限刷新循环；恢复「芝麻开门」格式；考勤表星期口径修正。

## v1.3.41 – v1.3.43

- 内容指纹乐观锁同步、启动门闩；工具栏文件操作收进「更多」菜单并补更新红点；格式栏独立第二行。
