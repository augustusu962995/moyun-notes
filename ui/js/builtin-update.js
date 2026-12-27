/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.75",
  notes: "v1.3.75 更新：\n- 录音时间轴联动：分段实时转写的逐字稿每段行首带 [mm:ss] 时间戳，点击即打开录音并定位到该时间播放；回放弹窗新增逐字稿时间轴（点任意段切播、当前段高亮并自动滚动、已播段变淡）；录音中的实时文字记录同步显示时间戳。\n- 块右键菜单精简：最上方新增剪切 / 复制 / 粘贴（选中文字时操作选区、未选中时复制整段；粘贴插入光标或替换选区）；移除字号 12–72 长列表、正文/标题、上下标、对齐、列表等冗项，保留常用格式。\n- 修复粘贴图片后 Ctrl+Z 无效：粘贴图片与自动说明空块合并为一次撤销，按一次 Ctrl+Z 即可撤回整张图片；文字块内粘贴文字 / 富文本也可一次撤回。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.75/inknote-1.3.75.exe",
      size: 17291264,
      sha256: "a2473e4c3b96ddf8f889358b0739178c79c075219871beaa62ade8945993fbec",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.75/inknote-1.3.75.apk",
      size: 27509356,
      sha256: "37f949e44b041d682938d74bffdb5582e0d433b9827a67ea3a349aacc62f32a8",
    }
  },
};
