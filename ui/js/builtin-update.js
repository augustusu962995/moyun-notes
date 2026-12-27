/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.72",
  notes: "v1.3.72 更新：\n- 导入的表格（Excel / CSV / OneNote）工具条新增「转为在线表格」：每个工作表变成可编辑在线表格，可直接改单元格、增删行列、调列宽行高，并可继续嵌套子表；公式结果已求值、自动去掉尾部空行空列、保留首行标题；空表或超出上限的工作表会跳过并提示；转换可 Ctrl+Z 撤销。\n- 修复启动页设置：设置 →「启动页与默认位置」新增「启动时打开」，可选上次停留页面、指定页面或指定分区的第一页；指定后每次启动直接进入该页，不再进入上次所在的其他笔记本。\n- 文档：新增 OneNote 功能对标与借鉴路线图（docs/onenote-parity.md）。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.72/inknote-1.3.72.exe",
      size: 17263616,
      sha256: "f21e4faa1a78e87ec1cddcbfe222bbb92d88231038114f652ab34e240c3306fc",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.72/inknote-1.3.72.apk",
      size: 27474880,
      sha256: "d45e027ecbc6ccd297f319560a82d838cd9d12ea058188038b53eb8ff6180d70",
    }
  },
};
