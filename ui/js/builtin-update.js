/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.49",
  notes: "修复「显示的笔记本」弹窗错位：缺失列表样式导致复选框单独占行、图标/名称/页数各断一行、勾对不上文字。现改为单行对齐：复选框·彩色图标·笔记本名称（省略号）·页数（右对齐），未勾选图标与名称淡化",
  publishedAt: 1797088000000,
  files: {
    windows: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.49/inknote-1.3.49.exe",
      size: 16131584,
      sha256: "23a9c4e8813fbdc5dedf157b95fa3320e75533344252c6444376a87d9f5986fc",
    },
    android: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.49/inknote-1.3.49.apk",
      size: 25436812,
      sha256: "11e70477981ce98d318c2551db32cda63931445cb1c34abde9bf437bfe20b75e",
    },
  },
};
