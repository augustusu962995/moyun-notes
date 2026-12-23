/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.60",
  notes: "v1.3.60 更新：1) 桌面端新增流式视图（线性整理），工具栏/视图菜单一键在流式与画布间切换，内容块按顺序竖排；2) 手机端新增底部速记条，回车即记成一个文字块并可连续输入；3) 手机端格式条精简为 7 个 44px 按钮，样式/字体/高亮/列表/对齐收进更多面板；4) 聚焦自动滚动、软键盘联动、编辑页隐藏悬浮按钮；5) 自动补标题不再打断输入焦点与选区。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.60/inknote-1.3.60.exe",
      size: 17097728,
      sha256: "889782d6d07cfc632fbaff57f3e72f85cd0432f4c327fb4b9e0eb126eed1d59b",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.60/inknote-1.3.60.apk",
      size: 27219236,
      sha256: "3f2bb903cccfdc596791595c04a84c69e994fab9e67e73f1fbb7747cd6217595",
    }
  },
};
