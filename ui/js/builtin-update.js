/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.91",
  notes: "v1.3.91\n\n### 新功能\n- 退出时如果等待超过三秒，会显示等待提示。系统拒绝关窗时可查看提示并重试。\n\n### 修复\n- 修复 Windows 点击关闭按钮后窗口仍然停留的问题。退出前等待笔记和云同步设置保存，写入失败时保留窗口并提示重试。\n- 修复已下载旧安装包时无法发现后续更新的问题。安装前先保存正在编辑的内容。\n\n### 改进\n- 检查更新时核对两个官方入口。网络异常和安装包校验冲突会分别提示。\n- 手动与后台下载共用同一份安装包，避免重复下载。安装失败后可以重试。",
  publishedAt: 1798884913224,
  files: {
    windows:     {
      url: "https://github.com/augustusu962995/moyun-notes/releases/download/v1.3.91/inknote-1.3.91.exe",
      size: 17420288,
      sha256: "e2cf3ff6cdecfbbb91e88af3a449ad0e3ccbda4de573523b39e16df5cda15a08",
    },
    android:     {
      url: "https://github.com/augustusu962995/moyun-notes/releases/download/v1.3.91/inknote-1.3.91.apk",
      size: 27720780,
      sha256: "4990bf2b9badf5fa942a98231987fc0ca8bcc2cbcd51f29b8fefbeb496f02a3b",
    }
  },
};
