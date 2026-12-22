/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.53",
  notes: "v1.3.53：重做「更多格式」面板（图标+中文名卡片、字号下拉、连续套格式不自动关闭）；官方浏览器扩展一键剪藏（复制后墨云笔记 Ctrl+V 生成页面）；Obsidian 仓库 / Notion 导出 ZIP 导入与 Obsidian 兼容仓库 ZIP 导出；Android 系统分享文字到墨云笔记；Linux / macOS 自动构建。 ",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.53/inknote-1.3.53.exe",
      size: 17068544,
      sha256: "356f114e61e7a526f38e02e359e0c6c79f472c6e8eaba2011d453e4b161f5c2e",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.53/inknote-1.3.53.apk",
      size: 27160944,
      sha256: "60cce1585d11bbd0731bd73f7e58d2268b3be6e6552740d354df3a939d3885e6",
    }
  },
};
