/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.82",
  notes: "v1.3.82 更新：\n- 点击右上角版本号可以查看更新内容，按版本列出每个版本改了什么。\n- 菜单、帮助和手机「更多」里也加了「更新内容」入口。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.82/inknote-1.3.82.exe",
      size: 17331200,
      sha256: "c5fc9d90ada3ad95b72978eb176f4e70def5c558eb931ff34e377bffe1076f51",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.82/inknote-1.3.82.apk",
      size: 27576076,
      sha256: "39d246f90cce02ffe5c64d85239a04dc0a0d932f936895418102e47148aa18b0",
    }
  },
};
