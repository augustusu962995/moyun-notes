/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.55",
  notes: "v1.3.55：新增主题包/模板包（.inktheme.json / .inktpl.json / .inkpack.json 与 INKNOTE-PACK1 分享码，模板库可保存当前页为模板，设置-外观管理主题库）；字号控件修复无反应：灰态点击提示、空块/失败提示、成功提示当前字号 px、支持 Ctrl+] / Ctrl+[ 放大缩小一号。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.55/inknote-1.3.55.exe",
      size: 17085440,
      sha256: "aeb5e52282532938a4a4bc1d3a2df86ffacbcd35215f4b1f60719618bccc90d1",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.55/inknote-1.3.55.apk",
      size: 27192740,
      sha256: "c019e441d47dc5af640f3dd4534b695b7f8be0533ae9fad9181364f48488c594",
    }
  },
};
