# 数据格式与可读镜像（DATA-FORMAT）

墨云笔记以 MIT 开源，用户数据归用户所有、格式公开可读。本文件说明磁盘上的数据布局，便于备份、迁移与脱离本软件阅读。

## 1. 数据目录

`%APPDATA%\com.inknote.app\`

| 路径 | 说明 |
|---|---|
| `inknote.json` | 主数据文件：`notebooks`（笔记本→分区→页面 ID 列表）、`pages`（页面对象，含 `blocks`）、`prefs`（偏好；**不含**任何 API Key / 云凭据） |
| `assets/` | 图片与附件，按内容 SHA-256 去重命名 |
| `backups/` | 最近 20 份 `inknote.json` 滚动备份（同样不含明文凭据） |
| `versions/<页面ID>/` | 单页历史版本（JSON） |
| `mirror/vault/` | **Markdown 可读镜像**（见下） |
| `secrets.json` | 仅非 Windows 平台：应用私有凭据文件（Windows 使用系统凭据管理器，无此文件） |

## 2. Markdown 可读镜像 `mirror/vault/`

每次保存（防抖 600ms 后的落盘）完成后约 1.2 秒自动重建，整体原子替换（先写 `vault.new`，再替换 `vault`）：

```
mirror/vault/
├─ README.txt
└─ <笔记本>/
   └─ <分区>[/<子分区>…]/
      ├─ <页面标题>.md          # 纯 Markdown：标题、标签、正文、待办、代码、表格、附件链接
      └─ <页面标题>.ink.json    # 同一页面的完整块结构（坐标、样式、表格保真信息），用于无损还原
```

- 文件名会把 `\ / : * ? " < > |` 与控制字符替换为 `_`，Windows 保留名（CON/NUL/COM1…）前加 `_`，超长截断到 60 字符；同目录重名自动追加 ` (2)`。
- `.md` 由 `ui/js/exporters.js` 的 `pageToMarkdown()` 生成；`prefs`、凭据、回收站内容不会进入镜像。
- 镜像只是**只读副本**：修改镜像不会回写主数据；主数据始终是 `inknote.json`。

## 3. 敏感凭据

AI API Key（`ai.apiKey` / `ai.audioApiKey`）、COS SecretKey（`sync.key`）、WebDAV 应用密码（`sync.davKey`）在落盘前由 Rust `secrets` 模块摘出：

- Windows：Windows Credential Manager，目标名 `com.inknote.app/<id>`；
- 其它平台：`<数据目录>/secrets.json`（应用私有目录）。

读取 `inknote.json` 时自动回填到内存，因此导出、同步脱敏（`sanitize_for_sync` 仍整体移除 `prefs.ai` 与 `prefs.sync`）等逻辑保持不变。

## 4. 编辑器形态：块式富文本（Windows / Android 同一套），不是 Markdown 编辑器

这是明确的产品与架构决策，避免“一边富文本、一边 Markdown”出现双真源冲突：

- **安卓端没有独立的 Markdown 编辑器**。Android APK 与 Windows 桌面版打包的是同一份 `ui/`（Tauri Android 壳 + 同一套 HTML/CSS/JS）。原生 Android 层只负责分享入口（`ACTION_SEND` → `window.__inknoteShare`），不提供第二套编辑界面。
- **页面唯一真源是 `pages[id].blocks`**：自由画布上的块数组。文字块（`type: "text"` / `"combo"`）的 `html` 字段保存受限内联 HTML（如 `<span style="font-size:16px;color:…">`、`<b>`、`<div>` 分行），编辑态是 `contenteditable` 富文本，由 `ui/js/richfmt.js` 的纯 DOM 格式引擎改样式，渲染/保存前经 `sanitizeHtml()` 清洗；在线表格（`type: "grid"`）是 `rows/cols/widths/heights` 结构化数据：普通单元格是字符串，含嵌套表格的单元格是 `{ "text": "上方文字", "table": { rows, cols, headerRow, widths, heights, pad } }`（子表结构与根表相同，最多 3 层，旧数据纯字符串完全兼容）；xlsx 导入表格保留保真 `table` 结构（只读平面表，Excel 格式本身不支持嵌套），待办/代码/图片/附件各有结构字段。文字块（`type: "text"`）与待办块（`type: "todo"`）还支持行内标签字段：`tags: ["待办", "重要", "客户A"]`（字符串数组，预设 待办/重要/问题/想法/稍后 + 任意自定义），`tagDone: true` 表示该段的「待办」标签已勾选完成；无标签的块不写这两个字段（旧数据完全兼容）。录音时间轴：音频附件块（`type: "file"`）可带 `segments: [{ "t": 秒, "text": "该段文字" }]`（分段实时转写时保存，用于回放高亮）；逐字稿文字块带 `audioAsset: "<录音资产名>"` 表示块内 `[mm:ss]` 文本可点击跳播（点击样式只存在于渲染层，存储与失焦后仍是纯文本 `[mm:ss]`）。**任何页面都不存在“Markdown 源文本”这种编辑态。** 文字 + 附件块（`type: "combo"`）的布局字段：`layout: "top" | "bottom" | "left" | "right"` 表示文字相对附件的位置（缺省 `top` = 文字在上、附件在下）；`itemsFlow: "grid" | "row" | "col"` 表示附件排列（缺省 `grid` 网格；`row` 横排一行可滑动；`col` 竖排一列）。外链在 `html` 中保存为标准 `<a href="https://…" target="_blank" rel="noopener noreferrer">`；纯文本网址在渲染层自动转为链接（不写回源文本）。
- **Markdown 只是边界格式，不参与编辑**：
  - 导入：`.md / .markdown / .txt`、Obsidian 仓库、Notion 导出 ZIP → 一次性解析成块（`ui/js/migrate`、`main.js`），之后就是普通富文本页面；
  - 导出：页面 → Markdown / 整本 → Obsidian 兼容仓库 `.zip`；
  - 只读镜像：`mirror/vault/*.md` 每次保存后生成，修改镜像不会回写主数据（见第 2 节）。
- **禁止事项（防止冲突）**：
  1. 不得在同一页面同时维护 `markdown` 与 `html` 两个可编辑真源；
  2. 不在安卓端另做“Markdown 模式”编辑器；若未来需要 Markdown 输入体验，只能作为「导入 / 导出 / 只读预览」边界，或整页转换（导出 Markdown → 再导入为新页面），不得原地双向同步；
  3. 粘贴进文字块的 Markdown 纯文本按字面文字处理（不自动渲染），需要结构化时走「导入」或粘贴已转换的 HTML。
