/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.73",
  notes: "v1.3.73 更新：\n- Word（.docx）预览新增「表格转在线」：文档预览工具栏与预览弹窗均可把文档里的表格转成可编辑的在线表格，插在文档下方；单元格内的嵌套表格会还原成「文字 + 子表同格」（最多 3 层）；原文档预览保留，可 Ctrl+Z 撤销，空表或超限表格会跳过并提示。\n- OneNote（.one）导入：含嵌套表格的表格直接导入为可编辑在线表格（文字 + 子表同格，最多 3 层，更深层摊成文字保留），普通表格仍为只读预览并可再一键转为在线表格。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.73/inknote-1.3.73.exe",
      size: 17278976,
      sha256: "d7c0080ba092cdef9a23473661559a166e0ee9053152b496e2747c557ccd5b0b",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.73/inknote-1.3.73.apk",
      size: 27482080,
      sha256: "4a61fe4a90ad5e52a26d0d1fd79b7070e3ed0aee7bf584bb2c20cc3f02471761",
    }
  },
};
