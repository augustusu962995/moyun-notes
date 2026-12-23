/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.63",
  notes: "v1.3.63 更新：1) 时间线速记新增搜索框，按碎片内容、页面标题、标签实时过滤；2) 新增来源范围筛选：全部页面 / 仅速记箱 / 仅收件箱分区；3) 新增标签筛选行，按常用标签及数量筛选，再点取消；4) 筛选时显示当前匹配数量，无匹配时给出提示。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.63/inknote-1.3.63.exe",
      size: 17105920,
      sha256: "80f7604442d5ca85426fac0e79eb5b54d04806e9517b70ff1abff7ff91e2d909",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.63/inknote-1.3.63.apk",
      size: 27229252,
      sha256: "27dc3ed04f081c4e3f800edb7d920be8062a4737a6efac200ea2d44d3e9e6c29",
    }
  },
};
