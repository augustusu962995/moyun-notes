/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.66",
  notes: "v1.3.66 更新：1) 全局 Ctrl+Z / Ctrl+Y 统一撤销，文字输入、删除、格式调整、移动缩放方块、表格单元格与行列、待办、代码块、图片说明等全部共用同一撤销栈；2) 同一位置连续打字按 0.8 秒停顿分段撤销，撤销后自动回到原方块继续输入；3) 撤销/重做保持当前画布缩放与滚动位置；4) 页标题、速记条、搜索框等普通输入框保留系统文本撤销。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.66/inknote-1.3.66.exe",
      size: 17202688,
      sha256: "04e3ed054e0c4f5ffd76a58f5c8ac6bb4383bccc28fa426c6cef55807690723c",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.66/inknote-1.3.66.apk",
      size: 27358116,
      sha256: "29e3fa737f33243825dc82b4496173dd9c29da6eb9f75a9187d2a163b676c364",
    }
  },
};
