/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.59",
  notes: "v1.3.59 更新：1) 新建页面固定落在当前所在分区并置顶，默认归属仅在无当前分区时兜底；2) 手机端启动首页去除底部提示文案，启动页设置改为中性描述；3) 明确桌面与安卓统一使用块式富文本编辑器，Markdown 仅用于导入、导出与只读镜像。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.59/inknote-1.3.59.exe",
      size: 17093632,
      sha256: "be18664edd0ad91b99acf9301122a3c205b7d06b66a0459ca5f90b11b0f226a6",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.59/inknote-1.3.59.apk",
      size: 27215396,
      sha256: "060e650353a1809addbaad965f8fd5fd1688eb4a8ddc3defaead4792bdc8f496",
    }
  },
};
