/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  "version": "1.3.52",
  "notes": "v1.3.52：新增网页剪藏（粘贴网址，正文/表格/图片存成新页面）、系统 OCR（Windows 自带 OCR，离线图片转文字，免配置）、OneNote .one 源文件导入（直接读取页面/文字格式/列表/表格/图片）；外链改用系统浏览器打开。",
  "publishedAt": 1797861429071,
  "files": {
    "windows": {
      "url": "https://gitee.com/one1eno/inknote/releases/download/v1.3.52/inknote-1.3.52.exe",
      "size": 16491008,
      "sha256": "b6b1c91a49945dbb20cbd8cda07de12a87fbbcce3cb9615e9c62d281a0f327c9"
    },
    "android": {
      "url": "https://gitee.com/one1eno/inknote/releases/download/v1.3.52/inknote-1.3.52.apk",
      "size": 25898496,
      "sha256": "bbfd6d6071651640a3e3deb5461994e6790e57977ebb2c52d84ad398f7c84bb8"
    }
  }
};
