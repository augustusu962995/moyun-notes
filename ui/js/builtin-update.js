/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.62",
  notes: "v1.3.62 更新：1) 画布空白处拖动框选多个块，Esc 取消，多选可一次删除；2) 选中块上方浮动对齐工具条：左右/顶底对齐、水平/垂直居中、水平/垂直等距、分组/取消分组；3) 多选或同组块可整组拖动；4) 拖动时与其它块或页面对齐自动吸附并显示虚线参考线。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.62/inknote-1.3.62.exe",
      size: 17105920,
      sha256: "b7d7d0b3b79a586f24ad2287913dffb9012e4a88c4254854921ed02763b9562d",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.62/inknote-1.3.62.apk",
      size: 27227716,
      sha256: "64d28029069cad682adf71c1c1a9f0f5281c00afebfe44a7cb1e14bb4fa6aaa3",
    }
  },
};
