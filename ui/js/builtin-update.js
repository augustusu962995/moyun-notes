/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.64",
  notes: "v1.3.64 更新：1) 文字块内嵌图片自动迁移为独立资产文件，主数据文件从 4.6MB 降至 0.68MB；2) 去标签改纯字符串处理、右侧面板收起时不重复渲染、保存路径合并为单次解析、镜像按变化页面增量写入并后台执行；3) 软件渲染环境自动关闭毛玻璃；4) 拖动白板改为按帧用位移变换平移并暂停其它块悬停，吸附参考线改为固定定位；5) 文字颜色色板扩展至 40 色，颜色弹层新增 RGB 调色盘（R/G/B 滑杆、数值输入、十六进制实时预览与应用）；6) 导出 HTML 自动解析内嵌图片。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.64/inknote-1.3.64.exe",
      size: 17198080,
      sha256: "4dcbfefd4b4a07f4101e5623f459120d509a3ffd3cb19741cbab8125702e4304",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.64/inknote-1.3.64.apk",
      size: 27356196,
      sha256: "94567221486aa854e09d714a88b1a5dae4d56ee0fbc9a7bf7602b044ed8b971d",
    }
  },
};
