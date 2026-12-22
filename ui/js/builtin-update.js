/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.57",
  notes: "v1.3.57：在线表格改为拖任意单元格边框调列宽/行高（蓝色参考线、悬停光标、双击边框恢复、重置尺寸）；默认输入文字 14px 宋体（含旧文字块一次性迁移）；字号调整成功不再弹提示；继续保留首次拖选文字修复。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.57/inknote-1.3.57.exe",
      size: 17089536,
      sha256: "9a3fd7855d3d35dfb406c616398e32914ca062a738fa372c5935248aee55f326",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.57/inknote-1.3.57.apk",
      size: 27194788,
      sha256: "082ae6b75611e6aae433e4aea3b1b14ddd21af16d766415ce8f9ece54c01d1ea",
    }
  },
};
