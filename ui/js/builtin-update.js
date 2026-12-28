/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.77",
  notes: "v1.3.77 更新：\n- 附件支持另存为 / 复制 / 用系统程序打开：图文块附件项悬停「⋯」或右键、预览弹窗底部均可另存为（默认原文件名）、复制附件（Windows 下可直接粘贴成文件到文件夹或聊天窗口）、用系统程序打开；独立附件卡片的右键菜单与双击弹窗同样支持。\n- 图片项支持图片另存为与复制附件；录音回放弹窗、Word 预览弹窗也可另存为 / 复制原件。\n- 手机端不提供复制附件文件，可用另存为或用系统程序打开。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.77/inknote-1.3.77.exe",
      size: 17298432,
      sha256: "fdd5ce4c8d6ae147ff8623c470552a1f1af502ba311326a93c2ba714c9c50e2a",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.77/inknote-1.3.77.apk",
      size: 27513452,
      sha256: "8a55c74950c512fab7c925c08cfc3369c28c7870482317dad7634df7516f4792",
    }
  },
};
