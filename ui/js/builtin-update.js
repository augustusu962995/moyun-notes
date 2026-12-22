/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.56",
  notes: "v1.3.56：修复未进编辑态首次拖选文字被整块拖动拦截（选中文字后字号/格式按钮没反应的根因），移动文字块改用 Alt+拖或左侧⠿；在线表格（插入表格选择行列）支持拖首行右边缘调列宽、拖首列底边缘调行高，双击或「重置尺寸」恢复自动，宽高随笔记保存。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.56/inknote-1.3.56.exe",
      size: 17085440,
      sha256: "a83e80cb14c442f19d5479e2f963826e44d8e60751300385e8c30ba71601a5d3",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.56/inknote-1.3.56.apk",
      size: 27193252,
      sha256: "13c959f41d24913984198c3a44222e10344ad049b879ad6a07e9b35a85d41483",
    }
  },
};
