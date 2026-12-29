/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.79",
  notes: "v1.3.79 更新：\n- 跨多个版本更新时，更新弹窗按版本从新到旧列全沿途所有版本的更新说明，并提示跨越了多少个版本，不再只显示最新一版。\n- 文字块里的网址自动识别为可点击链接；粘贴纯网址直接生成链接；单击链接即用系统浏览器打开（编辑态同样有效，拖选文字不误触）；右键链接可打开或复制链接地址。\n- 文字 + 附件块新增布局按钮：文字可在上 / 下 / 左 / 右，附件可在对应反方向，并可选附件网格 / 横排一行 / 竖排一列；切换即时生效、可撤销、随笔记保存同步。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.79/inknote-1.3.79.exe",
      size: 17327104,
      sha256: "6efc89a17da2230ebc2cc2a1b216786e038b786fefc9d70dedfd01297e4086fe",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.79/inknote-1.3.79.apk",
      size: 27572240,
      sha256: "65d310ae93625e0ebeb0f587d13a5e9a0e5f2a3939e0bd2f60babbc77d8152db",
    }
  },
};
