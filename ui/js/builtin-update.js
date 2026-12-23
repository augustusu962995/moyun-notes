/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.61",
  notes: "v1.3.61 更新：1) 速记条新增保存位置切换（当前页 / 速记箱），速记箱自动建在收件箱分区，记录时不跳页；2) 新增时间线速记，按日期列出全库文字碎片，点击跳转并定位；3) 新增碎片归位，把当前页文字块按顺序合并成新页面，可选标题、目标分区与移除原碎片。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.61/inknote-1.3.61.exe",
      size: 17101824,
      sha256: "6f7c1b7861f83ba204a4ecbfed8289d2a0e9deafeaafab536e16c9d3cf7d7bd8",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.61/inknote-1.3.61.apk",
      size: 27224132,
      sha256: "f3dabf8650a996004217d27231b37e861359e07ff18d5a997bdeee1b50db480a",
    }
  },
};
