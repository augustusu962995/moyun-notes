/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.68",
  notes: "v1.3.68 更新：1) 修复启动几秒后自动刷新闪一下：带内容指纹的同步清单改用哈希比对，不再按主数据体积判定「本地偏少」，仅旧版无指纹清单保留体积守卫并计入本机附件体积；2) 同步全自动：检测到云端有新内容、本地落后或云端仍是旧格式时自动下载合并或自动上传整理数据，状态变化过快时冷却后自动重试，不再显示「已暂停自动同步」横幅、也无需手动点「立即下载」；3) 新增本机页面数少于上次同步一半时的保护。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.68/inknote-1.3.68.exe",
      size: 17207296,
      sha256: "dc0938589caf5a906dd61170e5bea9e081901d90d51ec371fa79285db9b85471",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.68/inknote-1.3.68.apk",
      size: 27362468,
      sha256: "541dd522f42578a8a1ed71059c5eebddf5b4a48e29f7341acf44eb51e304849f",
    }
  },
};
