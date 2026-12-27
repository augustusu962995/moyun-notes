/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.70",
  notes: "v1.3.70 更新：\n- 手机端录音时新增「文字记录」面板：Android 端约每 15 秒分段转写并实时追加文字（需配置 AI 语音接口；未配置或桌面端在结束后生成逐字稿）；结束时自动无损合并为单个音频附件，保存为笔记附件并可继续生成 AI 纪要。\n- 手机端页面列表只保留右下角一个「+」入口（移除右上角重复的新建按钮）。\n- 修正内置更新清单说明文本的换行转义。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.70/inknote-1.3.70.exe",
      size: 17258496,
      sha256: "3dcda1d92bbedfefe09b87b91c74dfd83bd5aac7ff0c45495933bc40b068144d",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.70/inknote-1.3.70.apk",
      size: 27452816,
      sha256: "066895c5989e2c9f0dec933b2da50aca1821419cc1e93bc6570f7a6424457fb3",
    }
  },
};
