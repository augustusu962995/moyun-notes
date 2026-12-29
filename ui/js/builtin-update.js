/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.81",
  notes: "v1.3.81 更新：\n- 删除「产品原则」弹窗与 README 里的产品原则章节。\n- 界面说明文字改得更直接：首次运行提示、快速上手、云同步弹窗、关于窗口、手机首页和首次运行的欢迎页。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.81/inknote-1.3.81.exe",
      size: 17331200,
      sha256: "edbdb91df3b1ad096392716d724614cd8b27c6b008e86cc1c0e193f0234aec64",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.81/inknote-1.3.81.apk",
      size: 27576588,
      sha256: "56db2db86c8f0ec2f6e0e63f7c27f0b6535c96b460f243e0ca6233c4f0428224",
    }
  },
};
