/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.50",
  notes: "安全加固与质量补齐：云端数据脱敏同时移除同步凭据（COS SecretKey/WebDAV 密码不再上传云端，旧云端副本已清理）；AI 语音识别支持独立接口地址/Key 与明确报错提示；新增同步合并/去重/表格格式/脱敏单元测试与无头浏览器 UI 冒烟测试；CI 跨平台检查；开源社区文档与已知限制说明",
  publishedAt: 1797088000000,
  files: {
    windows: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.50/inknote-1.3.50.exe",
      size: 16135680,
      sha256: "c22d64ced65e34547682a0534b00e4a3088ecef8b7b8498b222ecd7dbb48d031",
    },
    android: {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.50/inknote-1.3.50.apk",
      size: 25438108,
      sha256: "b9b7f228599432d24a3a511acfdba1d399e8af550d0182348b8f9799240d1032",
    },
  },
};
