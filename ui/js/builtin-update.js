/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.54",
  notes: "v1.3.54：修复内嵌表格单元格底色/字号/对齐等样式不显示（CSP 内联样式被拦截）；格式条新增长驻字号控件 A− 缩小一号 / 当前字号 / A+ 放大一号；OneNote .one 导入说明补齐。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.54/inknote-1.3.54.exe",
      size: 17073152,
      sha256: "a569275e2c4a71db78de86f7d61922fced3a31b5aefb02e368e23a90473228d9",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.54/inknote-1.3.54.apk",
      size: 27162740,
      sha256: "62512831dd3ee870b342be0e863e44156b22c5029654c829b94135eccec41429",
    }
  },
};
