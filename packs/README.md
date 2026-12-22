# 墨云笔记 · 主题 / 模板包

三种文件都可以直接放进墨云笔记里用：

| 文件 | 格式 | 导入位置 |
|---|---|---|
| `*.inktheme.json` | 单套主题（浅色 + 深色配色） | 模板库「导入模板/主题包…」或 设置 → 外观 →「导入主题/模板包…」 |
| `*.inktplpack.json`（或单个 `*.inktpl.json`） | 一套模板（文字 / 待办 / 表格 / 代码块） | 模板库「导入模板/主题包…」 |
| `*.inkpack.json` | 主题 + 模板组合包 | 模板库 / 设置 → 外观，均可导入 |

也可以把文件内容压缩成**分享码**（`INKNOTE-PACK1:` + base64），在「导入分享码…」里粘贴。
模板库里可以把当前页面「保存当前页为模板」，再「导出我的包 / 分享码」发给别人。

## 主题包字段（`inktheme.json`）

```json
{
  "format": "inknote-theme",
  "version": 1,
  "name": "海盐清风",
  "author": "你的名字",
  "description": "一句话说明",
  "light": { "primary": "#1a73e8", "surface": "#f7faff", "...": "更多颜色令牌" },
  "dark":  { "primary": "#9ec1ff", "surface": "#10141a", "...": "更多颜色令牌" }
}
```

- 颜色只接受 `#RGB` / `#RRGGBB` / `#RRGGBBAA`；其它字段或非十六进制颜色会被拒绝。
- 可用令牌（浅色 / 深色各一套，缺的令牌沿用内置主题）：
  `primary onPrimary primaryContainer onPrimaryContainer primaryFixedDim secondary onSecondary secondaryContainer onSecondaryContainer tertiary onTertiary tertiaryContainer onTertiaryContainer error onError errorContainer onErrorContainer surface surfaceDim surfaceBright surfaceContainerLowest surfaceContainerLow surfaceContainer surfaceContainerHigh surfaceContainerHighest onSurface onSurfaceVariant outline outlineVariant inverseSurface inverseOnSurface inversePrimary muted gold`
- 只想改几个颜色也可以，例如只写 `"light": { "primary": "#00897b" }`。
- 想从当前界面直接改色：设置 → 外观 →「导出当前主题包」，改完颜色再导入即可（保存为 `.inktheme.json`）。

## 模板包字段（`inktpl.json` / `inktplpack.json`）

单个模板：

```json
{
  "format": "inknote-template",
  "version": 1,
  "name": "周报模板",
  "desc": "一句话说明",
  "icon": "file",
  "blocks": [
    { "type": "text", "w": 680, "html": "<b>本周关键产出</b>" },
    { "type": "todo", "w": 640, "items": [{ "text": "产出 1", "done": false }] },
    { "type": "table", "w": 760, "name": "本周数据.xlsx", "sheets": [{ "name": "数据", "cols": 3, "rows": [["指标","本周","变化"],["新增","",""]] }] },
    { "type": "code", "w": 680, "lang": "记录", "code": "..." }
  ]
}
```

模板包把多个模板放进 `"templates": [ … ]`，`format` 写 `"inknote-tplpack"`。
支持 `text`（白名单 HTML + 有限行内样式）、`todo`、`table`（≤6 表 / 200 行 / 30 列）、`code`（≤8000 字）四种块；单个模板最多 60 块；
图片 / 附件 / 手写 / 图表块不会进入模板包（保存当前页为模板时会自动跳过）。

> 安全：导入的包只做数据校验，不执行任何脚本；HTML 白名单过滤脚本/事件属性/危险标签与外链协议，样式只保留颜色、字号、对齐等白名单属性。
