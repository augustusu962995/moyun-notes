/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.92",
  notes: "v1.3.92\n\n### 新功能\n- 首次使用时提供一页可直接编辑或删除的欢迎示例，明确标注「示例」。不再预填会议记录、产品计划等内容，已有笔记不变。\n\n### 改进\n- 自由画布上的长笔记减少重复查找，重新计算页面高度、添加内容和点击空白处时更流畅。\n\n### 修复\n- 手机和电脑离线编辑同一页后，若原冲突副本已被修改，同步会保留整理过的副本和另一份稿件；相同内容再次同步时不重复创建副本。",
  publishedAt: 1798889767676,
  files: {
    windows:     {
      url: "https://github.com/augustusu962995/moyun-notes/releases/download/v1.3.92/inknote-1.3.92.exe",
      size: 17416192,
      sha256: "81a09d77f05bfb9b6e68c694ff553a25a3b24805c572d4639042242aa2696e88",
    },
    android:     {
      url: "https://github.com/augustusu962995/moyun-notes/releases/download/v1.3.92/inknote-1.3.92.apk",
      size: 27719244,
      sha256: "ffb01b55b2cb81db6ce649b947cd74ac2b7cd17c55101d453d09ff86fff84c93",
    }
  },
};
