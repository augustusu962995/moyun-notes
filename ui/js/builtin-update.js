/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.76",
  notes: "v1.3.76 更新：\n- 修复手机端启动时闪现空白块：启动视图（默认隐私首页）在启动屏淡出前完成切换，启动瞬间不再露出编辑器里的空白块或上次停留的页面。\n- 手机端冷启动（含同步合并后恢复原视图）在首屏绘制前完成视图切换，顶栏标题与底部导航高亮从第一帧起正确。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.76/inknote-1.3.76.exe",
      size: 17290752,
      sha256: "686ca7364ff300a7ce292e597a1ffb89ff3ce2832174357f5c692f170f27d2a7",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.76/inknote-1.3.76.apk",
      size: 27510000,
      sha256: "d54671f64a999f6cca9216d05166e871e3fddce62ed241dc8a50ca16a656100a",
    }
  },
};
