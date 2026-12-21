/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.51",
  notes: "v1.3.51：安全与体验加固 — 启动先黑屏修复（浅色窗口底 + 品牌启动屏）、严格 CSP、密钥存系统凭据库并清理历史明文、格式栏精简（8 常驻 + 更多面板，31 项全保留）、960–1100px 窄窗抽屉与 860×420 最小尺寸、Markdown 可读镜像；AI 服务商预设 / 刷新模型列表 / 对话·识图·语音分项测试；同步三步向导、同步体检、加密配对码换设备、可选端到端加密（AES-256-GCM + Argon2id）；菜单去重与 Android 端新版。",
  publishedAt: 1797088000000,
  files: {
    windows: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.51/inknote-1.3.51.exe",
      size: 16254464,
      sha256: "4202ebf63feb9f95bd292c8149b5755e946941f97bb301ec56852511547da1d1",
    },
    android: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.51/inknote-1.3.51.apk",
      size: 25615984,
      sha256: "6dc2fa007a6bf840c1ff5b51e6eb01cbe8632aeed81f3932f73f706d0c5779a3",
    },
  },
};
