# 安全策略

墨云笔记（InkNote）处理本地笔记，并可由用户配置云端同步与 AI 接口，安全很重要。

## 请这样做

- **不要**在 Issue、Pull Request、日志或截图中公开以下内容：AI API Key、腾讯云 COS SecretId/SecretKey、坚果云应用密码、Gitee/GitHub Token、真实私人笔记。
- 云同步桶（COS / WebDAV）请设置为**私有读写**；使用最小权限的子账号密钥，并定期轮换。
- 软件上传云端时会剥离 `prefs.ai`（AI 配置）与 `prefs.sync`（同步凭据）；云同步可选启用端到端加密（默认关闭，开启后主数据与附件在本机以 AES-256-GCM 加密、云端只存密文），未开启时笔记正文与附件为明文——请自由选择可信的云服务商。AI Key、云密钥保存在系统凭据库（Windows 凭据管理器 / Android 应用私有文件），不写入 `inknote.json`。
- 本地数据位于 `%APPDATA%\\com.inknote.app\\`，请依赖系统账户与磁盘加密保护；共享电脑请退出云同步或使用独立账户。

## 漏洞报告

如发现安全问题，请**不要**直接公开 Issue。请通过 GitHub Security Advisory（仓库 Security → Report a vulnerability）私下联系维护者，并尽量提供复现步骤与影响范围。本项目为 MIT 开源的个人维护项目，会尽快确认与修复。
