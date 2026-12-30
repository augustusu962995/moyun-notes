/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.84",
  notes: "v1.3.84\n\n### 新功能\n- 手机搜索浮层新增「×」关闭按钮；桌面键盘提示在手机上换成「点 × 或按返回键关闭」。\n\n### 改进\n- 同步拉取改为原地替换并刷新界面，不再整页重载；两台设备待机时不再反复闪启动屏，也不打断正在输入的文字。\n- 设备私有设置（主题、启动页、隐藏笔记本、模板包、AI 与同步凭据等）不再参与上云内容与云端指纹，两台设备设置不同也不会反复互相拉取。\n\n### 修复\n- 手机打开搜索浮层后按系统返回键优先关闭浮层，不再直接退出应用；切换视图或打开弹窗时也会收起搜索浮层。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.84/inknote-1.3.84.exe",
      size: 17331200,
      sha256: "1f950aa48206a19afa0479e777446d0c2ab22095f1d11a01457bf89284eefd09",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.84/inknote-1.3.84.apk",
      size: 27579020,
      sha256: "1287b94b1db8a9478ab5ba93de2bd52256c436ce3102ff5b86fd9cfbe7cb7403",
    }
  },
};
