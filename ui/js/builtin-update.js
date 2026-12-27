/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.71",
  notes: "v1.3.71 更新：\n- 在线表格支持 OneNote 式「表格嵌套」：选中单元格点「嵌套表格」即可在格子里插入子表（文字 + 子表同格，最多 3 层）；每层可独立输入/粘贴、加删行列、拖边框调列宽行高、首行标题；点「移除嵌套」保留外层文字，支持撤销。\n- 导出：HTML 保留真正的嵌套表格；Markdown 以〔子表：…〕标注。\n- Word（.docx）导入保留单元格里的嵌套表格与图片。\n- 说明：Excel（xlsx/xls）、ODS、CSV 本身没有嵌套表格概念，导入后为只读平面表；可编辑表格与 Word 预览支持嵌套。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.71/inknote-1.3.71.exe",
      size: 17263616,
      sha256: "2bb17aecf456a4b9d3dafe75ba6ecc9dbe6812ce2cf1a02cde7e05606dd9417a",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.71/inknote-1.3.71.apk",
      size: 27472320,
      sha256: "85ab47005c833fd172babad95c5ba0f030803458199bd764461633c7d248243d",
    }
  },
};
