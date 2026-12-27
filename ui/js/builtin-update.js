/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.69",
  notes: "v1.3.69 更新：\n- 手机端新增「录音 · AI 纪要」：一键录音（可暂停 / 继续，最长 60 分钟）或导入已有音频，结束后自动保存录音、语音转文字并生成标题、摘要、要点与待办，可修改后保存为新页面或追加到当前页；语音模型支持说话人分离时逐字稿自动标注说话人（如 gpt-4o-transcribe-diarize）。\n- Android 端使用原生录音，首次使用申请麦克风权限；音频附件卡片新增录音图标与弹窗试听。\n- Excel 日期列统一显示为 YYYY-MM-DD（旧表格数据预览与导出同步换算，纯月日与中文日期格式保持不变）。\n- 插入图片、附件或 Word 文档，以及单独粘贴 / 拖入一张图片或附件后，下方自动出现可编辑文字块，可直接写说明。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.69/inknote-1.3.69.exe",
      size: 17254912,
      sha256: "5bd52550a950e973a2a6dc214a8b4a13562d0d8a307d1d7a89a20cce6fcfb646",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.69/inknote-1.3.69.apk",
      size: 27448192,
      sha256: "edc0cb08c2495f00f9d2473d7fa494d176025f64fc535a0cf672df65a018d5b9",
    }
  },
};
