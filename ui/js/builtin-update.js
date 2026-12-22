/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.58",
  notes: "v1.3.58：重写文字格式引擎——字号/加粗/颜色改为就地更新样式 span，不再每点一次套一层；修复选中文字后放大缩小没反应、文字块被挤成窄条；历史 49 层嵌套 span 数据自动清洗还原；字号档位 10px 起、范围 8-96px。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.58/inknote-1.3.58.exe",
      size: 17093632,
      sha256: "69a737ed72317b28e13281546438ba097c53b9d9f94baf8851e6ae0eb41ab79c",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.58/inknote-1.3.58.apk",
      size: 27215012,
      sha256: "231937f8305029e330f014ffd50b731b3e37d27634c368a9c93a444de1506464",
    }
  },
};
