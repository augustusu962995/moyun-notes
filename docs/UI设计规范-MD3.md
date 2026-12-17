# 墨云笔记 · Material Design 3 界面规范

> 设计基准：Google **Material Design 3**（m3.material.io）
> 覆盖端：Windows / macOS 桌面端（expanded）· 平板（medium）· 手机（compact）
> 实现位置：`ui/css/app.css`（令牌 + 组件）· `ui/index.html`（结构）· `ui/js/shell.js`（移动端外壳）

---

## 1. 色彩系统（Color roles）

M3 的色彩不是"一堆色值"，而是**角色**：同一个角色在浅色/深色下取不同色相明度，组件只引用角色名。
本应用以 **青绿 Teal** 为种子色（seed），生成完整色调板。

### 1.1 主要角色

| 角色 | 浅色 | 深色 | 用在哪里 |
|---|---|---|---|
| `primary` | `#006A6A` | `#4CDADE` | 主按钮、链接、选中态、焦点环 |
| `on-primary` | `#FFFFFF` | `#00373A` | 主按钮上的文字 |
| `primary-container` | `#9CF1F2` | `#004F52` | FAB、图标底座、强调容器 |
| `on-primary-container` | `#002020` | `#9CF1F2` | 上述容器上的文字 |
| `secondary-container` | `#CCE8E7` | `#324B4B` | 导航选中指示器、页面卡片选中态 |
| `on-secondary-container` | `#051F1F` | `#CCE8E7` | 上述容器上的文字 |
| `tertiary-container` | `#D3E4FF` | `#334863` | "嵌入副本"徽标等次要标记 |
| `error` | `#BA1A1A` | `#FFB4AB` | 删除、失败提示 |
| `error-container` | `#FFDAD6` | `#93000A` | 错误 Snackbar |

### 1.2 表面层级（Surface containers）

M3 用"表面五级"表达层次，而不是只靠阴影。本应用严格按层级堆叠：

| 层级 | 浅色 | 深色 | 用途 |
|---|---|---|---|
| `surface` | `#F7FBF8` | `#0F1513` | 应用底色（功能轨） |
| `surface-container-low` | `#F1F5F2` | `#171D1B` | 抽屉（笔记本栏）、页面列表 |
| `surface-container` | `#ECEFED` | `#1B211F` | 画布底、顶栏、状态栏 |
| `surface-container-high` | `#E6EAE7` | `#262B2A` | 纸张（深色下提亮表达 elevation）、菜单、对话框 |
| `surface-container-highest` | `#E0E4E1` | `#303635` | 标签芯片、次级徽标 |
| `surface-container-lowest` | `#FFFFFF` | `#0A0F0E` | 浅色下的纸张、卡片 |

> **深色例外**：表格与 Word 预览来自 Office 文件，自带黑字浅底，深色主题下强制保持"白纸"（`#FFFFFF` / `#FBFBF9`），否则内容不可读。这是文档类容器的通行做法。

### 1.3 描边与反色

| 角色 | 浅色 | 深色 | 用途 |
|---|---|---|---|
| `outline` | `#6F7979` | `#889392` | 输入框、按钮描边 |
| `outline-variant` | `#BEC9C8` | `#3F4949` | 分隔线、表格线 |
| `inverse-surface` | `#2D3130` | `#DEE4E1` | Snackbar 底 |
| `inverse-on-surface` | `#EFF1EF` | `#2D3130` | Snackbar 文字 |

---

## 2. 字体（Type scale）

M3 的类型标尺按"用途"分级，不按字号拍脑袋。

| 令牌 | 字号 / 行高 | 字重 | 字距 | 用在哪里 |
|---|---|---|---|---|
| `display-small` | 36 / 44 | 400 | -0.2 | 页面标题（桌面） |
| `display-small`（compact） | 28 / 36 | 400 | 0 | 页面标题（手机） |
| `headline-small` | 24 / 32 | 400 | 0 | 对话框标题、正文 h2 |
| `title-large` | 22 / 28 | 400 | 0 | 列表主标题（分区名） |
| `title-medium` | 16 / 24 | 500 | 0.15 | 卡片标题、块标题 |
| `title-small` | 14 / 20 | 500 | 0.1 | 表格名、文档名 |
| `body-large` | 16 / 26 | 400 | 0.2 | 正文（画布文字、Word 正文） |
| `body-medium` | 14 / 20 | 400 | 0.25 | 界面正文、菜单项 |
| `body-small` | 12 / 16 | 400 | 0.4 | 摘要、辅助说明 |
| `label-large` | 14 / 20 | 500 | 0.1 | 按钮、导航栏标签 |
| `label-medium` | 12 / 16 | 500 | 0.5 | 状态栏、时间戳 |
| `label-small` | 11 / 16 | 500 | 0.5 | 徽标、表格页脚 |

字体栈：`Roboto → Segoe UI Variable → Noto Sans SC → PingFang SC → Microsoft YaHei UI`。
拉丁字母走 Roboto（Windows 上回退 Segoe UI Variable），中文自动落到思源黑体/苹方/微软雅黑。

---

## 3. 形状与高度

| 令牌 | 值 | 用途 |
|---|---|---|
| `shape-xs` | 4px | Snackbar、菜单、复选框 |
| `shape-s` | 8px | 芯片、输入框、列表项 |
| `shape-m` | 12px | 卡片、内容块、纸张（手机） |
| `shape-l` | 16px | 表格卡片、文档卡片、FAB、纸张（桌面） |
| `shape-xl` | 28px | 对话框、搜索面板 |
| `shape-full` | 999px | 按钮、导航指示器、图标按钮 |

高度（Elevation）用 M3 五级阴影，**只给需要"浮起"的元素**：纸张 level1、菜单/面板 level2、对话框/Snackbar/FAB level3。画布上的自由块默认无阴影，靠 outline 表达交互。

---

## 4. 组件映射

| M3 组件 | 应用内元素 | 关键规格 |
|---|---|---|
| **Navigation rail** | 最左侧功能轨 | 宽 80（窄窗 72），项 56×56，指示器 56×32 胶囊，选中 = `secondary-container` |
| **Navigation drawer** | 笔记本 / 分区栏 | 宽 280（窄窗 248），列表项高 40 圆角 full，选中 = `secondary-container` |
| **Navigation bar**（手机） | 底部四项 | 高 80，指示器 64×32，图标 22，标签 `label-medium` |
| **Top app bar**（手机） | 顶部标题栏 | 高 64，返回键 48×48，标题 `title-large` |
| **FAB** | 手机右下"新建页面" | 56×56，圆角 16，`primary-container`，level3 |
| **List / Card** | 页面列表项 | 圆角 12，选中 `secondary-container`，hover 8% 状态层 |
| **Assist chip** | 标签芯片 | 高 32，圆角 8，描边 `outline-variant` |
| **Segmented / Text button** | 表格"单页 / 全部""适应" | 高 32，圆角 full，文字 `label-medium` |
| **Outlined text field** | 分区内筛选、标签输入 | 高 44（筛选为 full 圆角），聚焦时 1px `primary` + 内侧描边 |
| **Dialog** | 模板库、确认框、导入报错 | 圆角 28，`surface-container-high`，按钮右对齐 |
| **Menu** | 右键菜单、更多菜单 | 圆角 4，项高 48 |
| **Snackbar** | 底部提示 | 圆角 4，`inverse-surface`，最长 560px |
| **Search view** | 全局搜索 | 圆角 28 大卡片，浮于 scrim 之上 |
| **Side sheet** | 右侧标签/历史面板 | 宽 320，左圆角 16，level2 |
| **Checkbox** | 待办勾选框 | 18×18，圆角 4，选中填充 `primary` |

交互状态统一用 **state layer**：hover 8%、focus 10%、pressed 10%、拖拽 16%，颜色取当前前景色的透明度叠加，不再单独定义 hover 背景色。

---

## 5. 响应式：M3 窗口尺寸等级

| 等级 | 宽度 | 布局 |
|---|---|---|
| **Expanded** | ≥ 1440 | 功能轨 80 + 抽屉 280 + 页面列表 264 + 画布；纸张最大 1440 |
| **Medium** | 960 – 1440 | 功能轨 72 + 抽屉 248 + 列表 232；纸张按 `100vw - 620` 自适应 |
| **Compact（平板/窄窗）** | 640 – 960 | 只保留功能轨 72，抽屉与列表收起 |
| **Compact（手机）** | < 640 | 单栏：顶部 app bar + 内容 + 底部导航 + FAB，隐藏功能轨 |

### 手机端（< 640px）行为

1. **顶栏**：显示上下文标题（笔记本 / 分区名 / 页面名），左侧返回键按层级回退（编辑 → 页面列表 → 笔记本）。
2. **底部导航**：笔记本 / 页面 / 搜索 / 模板，当前项有胶囊指示器。
3. **FAB**：新建页面，点击后直接进入编辑视图。
4. **内容块**：自由画布坐标在窄屏失去意义，改为**单列流式**（`position: relative`，宽度 100%，按顺序堆叠），块的四角缩放手柄隐藏。
5. **表格**：不再"适应压缩"（手机上会缩成蚂蚁字），保持 100% 宽 + 内部横向滚动，字号不动；表头的"单页/适应/模式"等文字按钮隐藏，只留图标操作。
6. **对话框/菜单**：从底部升起（bottom sheet 形态），圆角只保留上沿 28。
7. **触达尺寸**：所有可点元素 ≥ 48×48（M3 触摸下限），列表项 52。

---

## 6. 图标体系

线性图标（stroke 1.7，24 视框），语义与 M3 图标一致：

| 对象 | 图标 | 颜色 |
|---|---|---|
| 笔记本 | 笔记本（含书脊） | 笔记本自定义色，填充 22% + 描边实色 |
| 分区 / 子分区 | 便签（折角） | 同笔记本色系，逐级变淡 |
| 页面 | 纸张（右上折角） | `primary` |
| 表格块 | 网格 | `primary` |
| Word 块 | 文档 | `primary` |

---

## 7. 无障碍

- 正文与背景对比度 ≥ 4.5:1（`on-surface` 对 `surface` 为 15:1）。
- 深色主题不使用纯黑 `#000`，用 `#0F1513` 降低刺眼。
- 焦点可见：`:focus-visible` 统一 2px `primary` 焦点环，不用 `outline: none`。
- 触控目标最小 48dp；桌面端图标按钮 40dp（M3 桌面允许 40）。
- 颜色不是唯一信息载体：选中态同时有背景色 + 字重/颜色变化；错误提示同时有红色 + 文案。

---

## 8. 与旧版的差异

| 项 | 旧版（自定义） | 新版（M3） |
|---|---|---|
| 色彩 | 单一主色 + 手调灰阶 | 种子色生成的角色板，浅/深各一套 |
| 功能轨 | 34px 小图标按钮 | 56px 项 + 胶囊指示器 |
| 按钮 | 圆角 8px 方块 | 全圆角 40dp 高，三档（filled / outlined / text） |
| 卡片 | 细边框 + 弱阴影 | `surface-container` + level1，无重边框 |
| 提示 | 深色胶囊 | Snackbar（inverse-surface，4dp 圆角） |
| 对话框 | 圆角 14，标题 15px | 圆角 28，标题 headline-small |
| 移动端 | 无（四栏挤压到不可用） | 单栏 + 底部导航 + FAB + 流式块 |

---

## 9. 待做（需要额外条件）

- **手机独立安装包**：Android 需 Android SDK/NDK（约 1–2 GB）后由 Tauri 2 打包；iOS 必须 macOS + Xcode。
- **PWA**：给同一套前端加 manifest + service worker，可在手机浏览器"添加到主屏幕"，但需要先接好云同步（当前数据在 Tauri IPC 后面）。
- **动态取色（Material You）**：M3 支持从壁纸提取种子色；桌面端可读系统强调色，WebView2 下需额外桥接。
- **动效**：M3 强调"容器变换（container transform）"与"共享轴"过渡，目前只做了淡入/缩放，后续可加页面切换的 morph 动画。
