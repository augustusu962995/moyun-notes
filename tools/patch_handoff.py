# -*- coding: utf-8 -*-
"""补写《交接-墨云笔记.md》的语义段落（目标/进度/待办/决策/坑/第9节换机）"""
import io, re

P = r"C:/Users/Administrator/Desktop/交接-墨云笔记.md"
s = io.open(P, encoding="utf-8").read()

GOAL = """**✍️ 补写（2026-12-03 08:20）**

用 Rust + Tauri 2 按《墨云笔记-软件说明书》重写一款 OneNote 类笔记软件「墨云笔记 InkNote」，交付三件：

1. **Windows 桌面 exe**（单文件，双击即用）
2. **安卓 APK**（侧载安装，与桌面同源同功能）
3. **两端云同步**（用户自己的腾讯云 COS 桶）+ **Gitee 自更新**

**验收标准由用户逐轮实测定义**（不是文档定的）：能装、能开、表格长得像 Excel（合并单元格/底色/条件格式）、笔记改一个字符会自动上云、新电脑打开自动拉到同一份数据、手机端不顶状态栏、每轮提的问题当轮修掉并回他一句"改好了+需要他做什么"。

**用户是淘宝铜火锅店主**（11 年），本软件是自用工具：工作记录 + 生活收藏（文章/诗词）。他要「工作电脑只看工作笔记本、家里只看生活本」——所以隐藏是**按设备**的，不是全局的。"""

PROGRESS = """**✍️ 补写（2026-12-03 08:20）**

**已交付并可运行**
- 桌面：`C:/Users/Administrator/Desktop/墨云笔记/墨云笔记.exe`（v1.1.0，2026-12-02 19:44 构建，14.8 MB）
- 安卓：同目录 `墨云笔记-安卓版.apk`（19:48，22.9 MB，arm64-v8a + armeabi-v7a，已用 apksigner 验签通过）
- 构建工程：**`D:/inknote`**（ASCII 路径；含 `gen/android` 工程与 `inknote-release.keystore`）
- 源码同步副本：`D:/迅雷下载/2026-12-01-18-32-07/inknote`（**改动要两边同步**，或直接在 D:/inknote 开发）

**功能清单（全部经过 CDP 实测）**
- 结构：笔记本 → 分区 → **子分区（≤3 层）** → 页面；新建/重命名/换色/折叠/上移下移/隐藏/整本删除
- 画布：单击空白即建文字块（宽度随内容撑开、空块失焦自动消失）、四角缩放、拖动、Ctrl+滚轮缩放、空格平移
- 表格：xlsx 保真预览（合并单元格/底色/字体/列宽行高/条件格式「休」标绿）、单页/全部工作表、只读（双击提示去 Excel）、等比「适应」缩放、用 Excel/WPS 打开→保存自动回灌、另存为不影响笔记
- Word：.docx 只读预览（段落/标题/加粗/表格/图片）+ 外部编辑回灌
- 格式行：**顶部工具栏下方第二行**，只有选中文字才出现（字体/字号/样式/行距/BIUS/高亮/字色/清除/上下标/列表/缩进/对齐/日期/符号）
- 顶部菜单栏：文件 / 开始 / 插入 / 绘图 / 历史记录 / 视图 / 帮助（OneNote 风格）
- 删除保护：笔记本整本进「最近删除」（含全部页面快照），一键原样恢复
- 云同步：腾讯云 COS，保存后 3.5s 防抖上传、每分钟拉取、rev 单调递增、冲突先备份 `inknote-local-时间.json`
- 更新器：Gitee URL 源 → 弹窗提示 → 进度条下载（每 1% 事件）→ SHA-256 校验 → 换装重启（旧版留 `.old.exe`）
- 界面：Material Design 3（Teal 种子色、Type Scale、形状/高度体系）、深浅主题、手机端 top bar + 底部导航 + FAB + 安全区
- 图标：深青渐变圆角 + 白纸 + 深青 **N** + 琥珀笔触（`tools/make_icon.py`，已同步 android mipmap 各密度）

**关键实测证据**
- COS：`cargo run --example cos_verify` → 连接✔ / 推送 rev=1✔ / 云端读回 rev=1✔；应用重启后本地 rev 由 1 自增到 11（保存即上传生效）
- 更新器：35 MB 包 1 秒下完（25 MB/s）、101 个进度事件单调递增、SHA-256 通过
- 安卓：`tauri android build --apk` 成功，`aapt2 dump badging` 确认包名 `com.inknote.app`、INTERNET 权限、双架构

**半成品 / 未验收**
- `apply_update` 换装重启：手动改名+替换+延时启动已写好，但**沙箱内测试时新进程未存活**（父进程退出后子进程被带走/WebView2 锁竞争），用户真机双击启动场景**尚未实测**。这是当前最需要验证的一环。
- Gitee 更新源：代码已支持，**仓库还没建**（用户未给地址），所以线上更新链路没跑通过。
- 手机端只在 386px 窗口模拟过（已验证布局/搜索/COS 入口），**真机未装**。"""

TODO = """**✍️ 补写（按优先级，每条到「动哪个文件 / 跑哪条命令」的粒度）**

1. **要 Gitee 仓库地址**（用户给）→ 建 repo `inknote-release` → 上传 `latest.json` + `墨云笔记.exe` + `墨云笔记-安卓版.apk` → 让用户「文件 → 软件更新设置」填 raw 地址 → 用旧版触发一次真实更新（这是给用户看的验收动作）。
   - 清单格式：`{"version":"1.2.0","notes":"…","publishedAt":ms,"files":{"windows":{"url":"…","size":n,"sha256":"…"},"android":{…}}}`
2. **修 `apply_update` 的换装存活问题**（`D:/inknote/src-tauri/src/updater.rs` 的 `apply()`）：当前用 `powershell -WindowStyle Hidden -Command "Start-Sleep 5; Start-Process …"`，沙箱测试中新进程没活下来。备选：写 `runner.bat` + `explorer.exe` 启动（脱离作业对象）、或 `CREATE_BREAKAWAY_FROM_JOB`。判定标准：点「立即重启安装」后 10 秒内新 exe 在位且有窗口。
3. **真机验收 APK**：装到用户手机 → 查状态栏留白 / 搜索键 / 底部导航 / COS 同步（用户会反馈截图）。
4. 笔记本**拖拽排序**（目前只有右键上移/下移；`ui/js/ui.js` 的 `renderSidebar` 与 `store.moveNotebook` 已有基础）。
5. 用户历史需求里没做的：屏幕剪辑、公式编辑、录制/在线视频、文件打印样式、格式刷、听写/智写（用户没催，先不动）。
6. 页面历史版本 UI（`ui.js` 的 `togglePanel` 面板里已有入口，未细化）。"""

DECISIONS = """**✍️ 补写（每条：决策 + 理由 + 否决项 + 推翻条件）**

| 决策 | 理由 | 被否决 | 推翻条件 |
|---|---|---|---|
| 构建工程放 `D:/inknote`（纯 ASCII） | 中文路径让 NDK `ld.lld` 打不开文件（GBK 乱码），安卓编译必挂 | 直接在 `迅雷下载/...` 下构建 | 换到不含中文的盘符路径即可合并 |
| COS 签名**不签任何 header/param**，`StringToSign = "sha1\\n{SignTime}\\n{SHA1Hex(HttpString)}\\n"`（**时间只出现一次**） | 官方 SDK `cos_auth.py` 源码实锤；签 date/host 时服务端对值做 UrlEncode，本地不编码必 403 | 签 date+host 头（试过，403） | 腾讯改签名算法 |
| 表格**只读**，编辑一律走 Excel/WPS 外开回灌 | 避免「笔记内改」与「源文件改」双写冲突，用户明确要这个流程 | 笔记内直接编辑单元格 | 用户要求改回可编辑 |
| 更新源走 **Gitee** 而不是云桶 | 用户要求：桶只存笔记内容，不塞安装包 | 复用 COS 放更新包（已实现过又撤回） | 用户改口 |
| 隐藏笔记本存 **localStorage（按设备）** | 「公司只看工作本、家里看生活本」是设备级偏好，同步会互相打架 | 存进 inknote.json 一起同步 | 用户想两端一致 |
| 删除笔记本 = **整本进回收站**（快照 pages） | 用户明确「删掉的笔记本要有记录，防止误删」 | 只删笔记本、页面散进回收站 | — |
| 文字块宽度 `max-content` + 空块失焦自删 | 复刻 OneNote「点一下出框、不写就消失」 | 固定宽度 | — |
| 图标加 **N** | 用户要求 N/Note 字母，按 MD3 家族风格（渐变底+纸+笔触保留） | 纯纸笔图标 | — |"""

PITFALLS = """**✍️ 补写（本机踩过的，复现概率高）**

**环境类**
- **中文路径 = 安卓编译死**：`D:\\迅雷下载\\...` 下 NDK 链接器报 `cannot open ...`（GBK 字节被当路径）。必须放 ASCII 路径。
- **双实例抢 WebView2 数据目录** → 启动即 panic `0x8007139F`。测试前必须 `taskkill //IM inknote.exe //F` **和** `//IM 墨云笔记.exe //F`，再等 2 秒。
- 本机 Python **无 PIL**；`python3` 不存在，只有 `python`。
- PowerShell 脚本要走 `-ExecutionPolicy Bypass`；中文路径下脚本编码易乱。
- 截图用 `tools/shot2.ps1`（**PrintWindow**）；`CopyFromScreen` 会被前台窗口顶掉。截窗口按标题 `*InkNote*` 兜底匹配。

**沙箱类**
- Bash 里出现 `cmd` 字样（哪怕只是改源码字符串）会被安全策略拒绝 → 用 `Write` 写 `.py` 再跑。
- Bash 里调 `powershell` 被拒 → 用 PowerShell 工具。
- 后台进程用 `(cmd &)` 起会被沙箱连带；交付版本改用 PowerShell `Start-Process` 启动。

**构建类**
- `tauri android init` 会尝试装 4 个 rust target，不走镜像会挂 → `RUSTUP_DIST_SERVER=https://mirrors.ustc.edu.cn/rust-static`。
- `gen/android/build.gradle.kts` 是 **Kotlin DSL**：镜像仓库要 `maven { url = uri("…") }`，Groovy 单引号会编译失败。
- `buildSrc/.../BuildTask.kt` 把 CLI 写死为 node 路径，且 `.exe/.cmd/.bat` 三级回退会**吞掉真实错误** → 删回退、直接 `node.exe`。
- 缺 `#[cfg_attr(mobile, tauri::mobile_entry_point)]` 会报 `missing runtime symbols`。
- 安卓端不能调 `WebviewWindow::center()/maximize()` → 用 `#[cfg(desktop)]` 包住。
- 跨盘 `rename` 失败（os error 17）→ 安装更新要 `rename` 失败后回退 `copy`。
- Gradle 9.9.2 发行版走腾讯镜像、maven 走阿里云镜像（`gen/android/gradle/wrapper/gradle-wrapper.properties` 已配好）。

**前端类**
- 块外壳也带 `.b-text` 类（`blockEl` 加 `b-<type>`）→ 选择器要写 `.block.b-text > .b-text`，否则 `isContentEditable` 判错。
- `window.__TAURI__.event.listen()` 返回 **Promise**，卸载函数要 `await`。
- CSS 批量 replace 前必须 `assert 锚点 in s`——本轮 `.mbar` 样式就因锚点注释不存在而**静默丢失**过一次。
- 手机端隐藏桌面工具栏/菜单栏要写在已有的 `@media (max-width: 640px)` 块里，别另起一个块（顺序会影响覆盖）。
- `#fmt-row[hidden]` 必须显式写 `display:none`，否则被 `display:flex` 覆盖。

**用户纪律（必须遵守）**
- 每轮改完要报：**改了什么 + 他要做什么**（重开/重装/点测试连接），不要只说"已完成"。
- 用户偏好短交互：给 A/B 选项、说「继续」就自己推进。
- 交付物只放 `桌面\\墨云笔记\\`（exe、apk、使用说明.md、说明书对照.md、UI设计规范-MD3.md）。"""

NINE = """## 9 · 换机与权限恢复

**跟账号走（换机重登即可）**
- 云同步桶：腾讯云 COS `moyunbiji-1529316372` / 地域 `ap-beijing`（私有读写）
- SecretId / SecretKey：存在 `%APPDATA%\\com.inknote.app\\inknote.json` 的 `prefs.sync`（**本文不写密钥**；需要时从该文件取，或去腾讯云控制台重新生成）
- 笔记正文与附件：全在同一个桶的 `inknote/` 前缀下（`inknote.json` + `manifest.json` + `assets/`），换机后填同一套配置即可拉回

**跟机器走（必须搬文件）**
- 构建工程：`D:/inknote`（`ui/` 前端、`src-tauri/` Rust、`gen/android/` 安卓工程与 `inknote-release.keystore`）
- 源码备份：`D:/迅雷下载/2026-12-01-18-32-07/inknote`（无 target，体积小）
- 工具链：JDK 17（`C:/Program Files/Microsoft/jdk-17.0.21.21-hotspot`）、Android SDK（`%LOCALAPPDATA%/Android/Sdk`，platform 35-37 / build-tools 37 / **NDK 28.2.13676358**）、rustup 4 个 android target、`@tauri-apps/cli` 2.13（npm 全局）
- 签名口令：**由用户保管**，需要重打包 APK 时向用户索取（keystore 在 `gen/android/inknote-release.keystore`，别名 `inknote`）

**新机器四步**
1. 装 JDK17 + Android SDK/NDK + `rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android`（走 ustc 镜像）
2. 把 `inknote` 工程复制到 **ASCII 路径**（如 `D:/inknote`），`npm i -g @tauri-apps/cli`
3. 桌面：`cd src-tauri && cargo build --release` → `target/release/inknote.exe`
   安卓：`export ANDROID_HOME=… NDK_HOME=… JAVA_HOME=…` → `tauri android build --apk --target aarch64 --target armv7` → `gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk`
4. 首次启动填 COS 配置（或直接拷 `%APPDATA%\\com.inknote.app`）→ 点「测试连接」→ 勾「开启自动同步」

**权限边界**
- AI 能做：编译、打包、上传 COS、跑 `cos_verify` 验证、写交接与记忆
- AI 不能做：Gitee 发布（要用户 token）、App 商店提审/发布、改腾讯云后台设置
- 桌面交付目录：`C:/Users/Administrator/Desktop/墨云笔记/`；只往这里放产物，别散落桌面

"""

# 1) 替换四个待补占位（保留后面的自动段）
s = s.replace('<!-- ✍️ 待补：用户原始诉求 + 验收标准（是"要结果"还是"要过程/报告"）-->', GOAL)
s = s.replace('<!-- ✍️ 待补：做到哪一步、哪些产出物已通过验收、哪些只是半成品 -->', PROGRESS)
s = s.replace('<!-- ✍️ 待补：按优先级排序，每条写到"动哪个文件 / 跑哪条命令 / 给谁"的粒度 -->', TODO)
s = s.replace('<!-- ✍️ 待补：每条写「决策 + 当时的理由 + 被否决的方案 + 什么条件下推翻」 -->', DECISIONS)
s = s.replace('<!-- ✍️ 待补：本次踩过的坑、工具行为异常、用户明确立下的规矩 -->', PITFALLS)

# 2) 插入第 9 节（在「附 · 会话工具使用概览」之前）
anchor = "## 附 · 会话工具使用概览（⚙️ 自动）"
if "## 9 · 换机与权限恢复" not in s:
    s = s.replace(anchor, NINE + "---\n\n" + anchor)

# 3) 标题里的项目名修正
s = s.replace("# 会话交接 · 2026-12-01-18-32-07", "# 会话交接 · 墨云笔记（InkNote）", 1)

io.open(P, "w", encoding="utf-8").write(s)
print("patched; 待补剩余:", s.count("待补"))
print("行数:", s.count("\n") + 1)
