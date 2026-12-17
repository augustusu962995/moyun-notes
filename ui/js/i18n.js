/* 界面语言：中文 / English
 * 思路：以中文原文为 key 做映射（tr），配合 data-i18n 标记动态文本，
 * 尽量不改散落在各文件的字符串字面量，降低回归风险。 */

import { S, markDirty } from "./store.js";

const DICT = {
  "语音接口地址（可选，独立服务商时填）": "Speech API base URL (optional)", "语音接口 Key（可选）": "Speech API key (optional)",
  // 菜单栏
  "文件": "File", "开始": "Home", "插入": "Insert", "绘图": "Draw",
  "历史记录": "History", "视图": "View", "帮助": "Help",
  // 文件菜单
  "新建笔记本": "New notebook", "新建分区": "New section", "导入…": "Import…",
  "导出…": "Export…", "显示/隐藏笔记本": "Show / hide notebooks",
  "默认文字格式…": "Default text format…", "启动页与默认位置…": "Launch page & default location…",
  "云同步设置": "Cloud sync settings", "软件更新设置…": "Update settings…",
  "新建页面": "New page", "插入文本": "Insert text", "撤销 (Ctrl+Z)": "Undo (Ctrl+Z)",
  "重做 (Ctrl+Y)": "Redo (Ctrl+Y)",
  // 插入菜单
  "文本": "Text", "待办清单": "To-do list", "表格（选择行列）": "Table (choose rows & cols)",
  "导入本地表格…": "Import local spreadsheet…", "图片": "Image", "附件": "Attachment",
  "图文块（文字 + 附件）": "Combo (text + attachment)", "手写": "Handwriting", "代码块": "Code block",
  "新增手写区域": "New handwriting area",
  // 历史 / 视图 / 帮助
  "最近删除（页面/笔记本）": "Recently deleted (pages/notebooks)", "页面历史版本": "Page history",
  "显示的笔记本…": "Visible notebooks…", "切换主题": "Switch theme", "右侧面板": "Side panel",
  "适应窗口": "Fit to window", "检查更新": "Check for updates", "快捷键": "Keyboard shortcuts",
  "关于墨云笔记": "About InkNote", "切换到浅色": "Switch to light", "切换到深色": "Switch to dark",
  // 工具栏
  "待办": "To-do", "表格": "Table", "图文": "Combo", "代码": "Code",
  "文本块": "Text", "手写板": "Ink pad", "拖动移动": "drag to move",
  // 移动端
  "返回": "Back", "云同步": "Sync", "搜索": "Search", "更多": "More", "进入笔记本": "Enter notebooks",
  "笔记本与分区": "Notebooks & sections", "页面": "Pages", "墨云笔记": "InkNote",
  "模板": "Templates", "最近删除": "Recently deleted", "回到桌面版布局": "Back to desktop layout",
  "导出当前页面": "Export current page", "显示的笔记本": "Visible notebooks", "新建页面": "New page",
  "检查更新": "Check for updates", "启动页与默认位置": "Launch page & default location",
  // 设置面板
  "设置": "Settings", "外观": "Appearance", "语言": "Language", "系统": "System",
  "人工智能": "AI", "浅色": "Light", "深色": "Dark", "自动（跟随系统）": "Auto (follow system)",
  "毛玻璃效果": "Glassmorphism effect", "界面语言": "Interface language",
  "随系统启动": "Start with system", "开机自动运行墨云笔记": "Run InkNote automatically at startup",
  "AI 接口地址": "AI API base URL", "API Key": "API Key", "模型": "Model",
  "测试连接": "Test connection", "AI 速记": "AI quick note", "测试": "Test",
  "AI 识别与分析": "AI recognition & analysis", "AI 识别（语音 / 截图）": "AI recognition (voice / screenshot)",
  "截图 / 聊天截图分析": "Screenshot / chat screenshot analysis", "语音 / 录音转文字": "Voice / recording to text",
  "语音 / 录音转文字": "Voice / recording to text", "截图 / 聊天截图分析": "Screenshot / chat analysis",
  "打开 AI 速记": "Open AI quick note", "保存": "Save", "取消": "Cancel", "确定": "OK",
  "连接正常": "Connection OK", "配置已保存": "Settings saved",
  "把选中的文字交给 AI 整理，_inserted_ 到当前页": "Let AI organize selected text, then insert into current page",
  "整理并插入": "Organize & insert", "整理中…": "Organizing…",
  "请先选中一段文字，或直接输入要记录的内容": "Select some text first, or type what to record",
  "AI 未配置": "AI not configured", "请先到 设置 → 人工智能 配置接口": "Configure the API in Settings → AI first",
  "整理失败": "Organize failed",
  // 通用动作
  "关闭": "Close", "删除": "Delete", "重命名": "Rename", "复制": "Copy", "粘贴": "Paste",
  "保存": "Save", "返回": "Back", "全选": "Select all", "已保存": "Saved", "保存中…": "Saving…",
};

let lang = "zh";

export function initLang() {
  lang = S.db?.prefs?.lang === "en" ? "en" : "zh";
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  // 注入全局翻译函数，供 util.js 的菜单/toast 使用（规避模块循环依赖）
  window.__tr = tr;
}

export function getLang() {
  return lang;
}

export function tr(text) {
  if (lang !== "en" || typeof text !== "string") return text;
  if (DICT[text] !== undefined) return DICT[text];
  // 带省略号/空白的宽松匹配
  const key = text.trim();
  if (DICT[key] !== undefined) return DICT[key];
  return text;
}

/** 设置语言并落地 */
export function setLang(next) {
  lang = next === "en" ? "en" : "zh";
  S.db.prefs.lang = lang;
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  markDirty();
  // 触发重新翻译已渲染的静态节点
  applyLangToDom();
}

/** 遍历 DOM，把 data-i18n（值为中文原文）的节点翻译成当前语言。
 *  记录 data-i18n-zh 原值，切回中文时还原。 */
export function applyLangToDom() {
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const zh = el.dataset.i18nZh || el.dataset.i18n || "";
    el.dataset.i18nZh = zh;
    const val = lang === "en" ? tr(zh) : zh;
    if (el.hasAttribute("title")) {
      el.title = val;
    } else if (el.hasAttribute("placeholder")) {
      el.placeholder = val;
    } else {
      el.textContent = val;
    }
  });
}
