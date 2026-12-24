/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.65",
  notes: "v1.3.65 更新：1) 方块四条边各管一个方向：左右边只改宽、上下边只改高，拖边时另一尺寸与位置不跳；四角同时改宽高（图片等比）；2) 文字/待办/图文块支持上下缩放，超出内容块内滚动，双击上下边恢复自动高度；3) 选中方块不再抬高压住邻块，缩放手柄命中区收进方块内侧，边缘 16px 内点击优先选中该块不误建文字块，拖动/缩放后不残留手柄状态。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.65/inknote-1.3.65.exe",
      size: 17198592,
      sha256: "588fde23689b93c452fb10f513f503fc0dd2e01074ef00e61faae2e801044911",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.65/inknote-1.3.65.apk",
      size: 27357092,
      sha256: "62c7824e819dbd44a724968dca3ea5e0adc3965d00b550d63965a5e71d4e7480",
    }
  },
};
