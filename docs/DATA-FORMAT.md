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
