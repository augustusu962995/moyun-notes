/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.67",
  notes: "v1.3.67 更新：1) 云同步状态常驻顶部工具栏胶囊（已同步 / 同步中 / 未开启 / 暂时连不上 / 需处理），手机端云图标带状态点；2) 出现暂停自动同步、本地数据明显少于云端、上传或下载失败时，在内容区顶部显示高对比横幅并附「立即下载 / 打开云同步」与关闭按钮，不再用底部提示遮挡正文；3) 修复错误提示深色底配暗红字看不清，改为高对比红色提示。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.67/inknote-1.3.67.exe",
      size: 17202688,
      sha256: "ddc9589ba8fb30730efaf4d5dd24f877b0a678e09aa2f6fa79b4d4622f558a55",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.67/inknote-1.3.67.apk",
      size: 27360932,
      sha256: "0481cb50d3de6d38124478dcf34a3295ae8fd71bc0ed863a0e8eec250bd6aad1",
    }
  },
};
