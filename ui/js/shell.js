import { openFind } from "./find.js";
/* =====================================================================
   移动端外壳（Material Design 3 · compact 断点）
   - Bottom navigation bar 切换「笔记本 / 页面 / 搜索 / 模板」
   - Top app bar 显示当前上下文标题 + 返回
   - FAB 新建页面
   桌面端这些元素由 CSS 隐藏，逻辑不会触发。
   ===================================================================== */
import { S, currentPage, on, selectSection, selectPage, markDirty, quickInboxPage } from "./store.js";
import { $, $$, icon, esc, showMenu, toast } from "./util.js";
import { addBlock, maybeAutoTitle, appendTextToPage, renderCanvas } from "./blocks.js";
import { openFragmentTimeline, openOrganizeFragments } from "./fragments.js";
import { openSyncModal } from "./sync.js";
import { openUpdateSourceModal, checkForUpdate } from "./update.js";
import { openNotebookVisibility, openLaunchModal, preferredSectionId } from "./ui.js";
import { openSettings } from "./settings.js";
import { openRecordModal } from "./meeting.js";
import { openTagSummary } from "./tags.js";

export const isCompact = () => window.matchMedia("(max-width: 640px)").matches;

/* ---------- 系统返回键/边缘手势 → 应用内逐级返回 ----------
   Android 端由 MainActivity 的返回回调直接调用 window.__inknoteBack()，
   不再走 webview.goBack()/popstate。视图层级只用 body[data-view] 记录，
   彻底去掉 history 哨兵 —— 之前 pushState + history.go() 与 popstate 互相打架，
   表现为「点笔记本后在 页面/编辑 之间无限来回跳」。 */

/* 视图切换防抖 + 点击穿透保护：
   - 一次点按只允许切一次视图（350ms 内的再次切换直接忽略），避免连点/多事件叠加来回跳；
   - 切完视图后吞掉 300ms 内的 pointerdown/touchend/click，防止同一根手指落到新视图的元素上
     （点笔记本 → 页面列表里恰好有个页面被"点中" → 又跳编辑）。 */
const VIEW_COOLDOWN = 350;
let lastViewAt = 0;
let viewTimer = null;
const viewLog = [];
window.__inknoteViewLog = viewLog; // 排查用：记录最近 30 次视图切换

function swallowClicks(ms) {
  const until = Date.now() + ms;
  const handler = (e) => {
    if (Date.now() > until) return;
    e.stopPropagation();
    e.preventDefault();
  };
  const types = ["pointerdown", "touchend", "click"];
  types.forEach((t) => document.addEventListener(t, handler, true));
  setTimeout(() => types.forEach((t) => document.removeEventListener(t, handler, true)), ms + 30);
}

/* 供 Android 原生层调用：返回 true 表示已在应用内处理返回，false 表示可退出应用。
   优先关闭浮层（菜单/弹窗/手写工具条/格式行），再按视图层级逐级返回。 */
window.__inknoteBack = function () {
  // 0) 先收起格式弹层（「更多格式」面板 / 颜色面板）：只关面板，不离开当前编辑页
  try { if (window.__inknoteCloseFmtUI?.()) return true; } catch {}
  // 0.5) 关掉搜索浮层（手机底部「搜索」打开）：否则在首页按返回会直接退出应用
  const searchOv = document.getElementById("search-overlay");
  if (searchOv && !searchOv.hidden) { searchOv.hidden = true; return true; }
  // 1) 关掉右键菜单 / 模态弹窗
  const menu = document.getElementById("menu");
  if (menu && !menu.hidden) { menu.hidden = true; return true; }
  const overlay = document.getElementById("modal-overlay");
  if (overlay && !overlay.hidden) { document.getElementById("modal-close")?.click(); return true; }
  // 2) 关掉手写工具条
  const bar = document.getElementById("ink-toolbar");
  if (bar && !bar.hidden) { bar.hidden = true; return true; }
  // 3) 视图层级返回：编辑 → 页面 → 笔记本 → 隐私首页（返回手势不受防抖限制）
  const view = document.body.dataset.view;
  if (view === "editor") { setView("pages", true); return true; }
  if (view === "pages") { setView("notebooks", true); return true; }
  if (view === "notebooks") { setView("home", true); return true; }
  return false; // 已在隐私首页，交给系统退出
};

export function setView(view, force = false) {
  const cur = document.body.dataset.view;
  if (cur === view) return;
  const now = Date.now();
  if (!force && now - lastViewAt < VIEW_COOLDOWN) {
    viewLog.push({ t: now, from: cur, to: view, skipped: true });
    if (viewLog.length > 30) viewLog.shift();
    return;
  }
  lastViewAt = now;
  viewLog.push({ t: now, from: cur, to: view, forced: !!force });
  if (viewLog.length > 30) viewLog.shift();
  applyView(view);
  swallowClicks(300);
}

/** 延后切视图：同一时刻只保留最后一个定时器，避免连点堆叠 */
function scheduleView(view, delay = 60) {
  if (viewTimer) clearTimeout(viewTimer);
  viewTimer = setTimeout(() => { viewTimer = null; setView(view); }, delay);
}

function applyView(view) {
  document.body.dataset.view = view;
  // 切视图时收尾：关闭格式弹层 / 底部格式条 / 搜索浮层，清掉选区并让输入框失焦
  try { window.__inknoteHideFmtUI?.(); } catch {}
  const searchOv = document.getElementById("search-overlay");
  if (searchOv) searchOv.hidden = true;
  if (view !== "editor") {
    try { document.activeElement?.blur?.(); } catch {}
    try { getSelection()?.removeAllRanges(); } catch {}
  }
  syncNav(view);
  syncTitle();
}

export function syncNav(view = document.body.dataset.view) {
  $$("#m-navbar .mnav").forEach((b) => {
    const k = b.dataset.mnav;
    // 隐私首页不对应任何底部标签，四个 tab 都不高亮
    const on = (k === "notes" && view === "notebooks") || (k === "pages" && (view === "pages" || view === "editor"));
    b.classList.toggle("is-on", on);
  });
}

export function syncTitle() {
  const el = $("#m-title");
  if (!el) return;
  const view = document.body.dataset.view;
  if (view === "home") el.textContent = "墨云笔记";
  else if (view === "notebooks") el.textContent = "笔记本与分区";
  else if (view === "pages") el.textContent = $("#pl-section-name")?.textContent || "页面";
  else el.textContent = currentPage()?.title || "墨云笔记";
}

function toggleTheme() {
  $("#btn-theme")?.click();
}

/* ---------- 速记目标：当前页 / 速记箱 ---------- */
function quickTarget() {
  return S.db?.prefs?.quickTarget === "inbox" ? "inbox" : "page";
}
function toggleQuickTarget() {
  const next = quickTarget() === "inbox" ? "page" : "inbox";
  S.db.prefs ||= {};
  S.db.prefs.quickTarget = next;
  markDirty();
  if (next === "inbox") { try { quickInboxPage(); } catch {} }
  const qi = $("#quick-input");
  if (qi) qi.placeholder = next === "inbox" ? "记一条到速记箱，回车保存…" : "记一条，回车保存…";
  toast(next === "inbox" ? "之后的速记会存到「速记箱」" : "之后的速记会追加到当前页面", "ok");
}
function openQuickInbox() {
  const pg = quickInboxPage();
  if (!pg) { toast("找不到可用的收件箱分区", "err"); return; }
  selectPage(pg.id);
  if (isCompact()) setView("editor", true);
}

/** 手机冷启动落位：默认隐私首页（不露出上次看的笔记），用户可在设置里改为笔记本列表。
 *  必须在首次绘制 / 启动屏淡出**之前**调用：index.html 的 body 初值是 data-view="editor"，
 *  等 initShell 再切视图的话，启动屏淡出的那 0.2s 会先露出编辑器的空白块（或上一页内容）。
 *  同步拉取合并后的 reload 不是冷启动：恢复重载前所在视图，别把用户甩回欢迎页。 */
export function applyInitialView() {
  if (!isCompact()) return;
  let launch = S.db?.prefs?.mobileLaunch === "notebooks" ? "notebooks" : "home";
  try {
    const rv = sessionStorage.getItem("inknote.resumeView");
    if (rv) {
      sessionStorage.removeItem("inknote.resumeView");
      if (rv === "notebooks" || rv === "pages" || rv === "editor") launch = rv;
    }
  } catch {}
  if (document.body.dataset.view !== launch) applyView(launch);
}

export function initShell() {
  window.addEventListener("inknote:goto-editor", () => { if (isCompact()) setView("editor", true); });
  // 冷启动视图已由 boot 在渲染前通过 applyInitialView() 落位，这里不再重复切换。

  // 首页只做一件事：点一次进入笔记本
  $("#m-enter")?.addEventListener("click", () => setView("notebooks", true));

  const nav = $("#m-navbar");
  nav?.addEventListener("click", (e) => {
    const btn = e.target.closest(".mnav");
    if (!btn) return;
    const k = btn.dataset.mnav;
    if (k === "notes") setView("notebooks");
    else if (k === "pages") setView("pages");
    else if (k === "search") $('[data-rail="search"]')?.click();
    else if (k === "templates") $('[data-rail="templates"]')?.click();
  });

  $("#m-back")?.addEventListener("click", () => {
    const view = document.body.dataset.view;
    if (view === "editor") setView("pages");
    else if (view === "pages") setView("notebooks");
    else if (view === "notebooks") setView("home");
  });

  $("#m-search")?.addEventListener("click", () => $('[data-rail="search"]')?.click());
  $("#m-record")?.addEventListener("click", () => openRecordModal());

  $("#m-more")?.addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.right - 200, r.bottom + 6, [
      { label: "录音 · AI 纪要（记录面聊）", icon: "mic", run: openRecordModal },
      { label: "设置…", icon: "grid", run: openSettings },
      { label: "云同步与配对", icon: "cloud", run: () => openSyncModal() },
      { label: "模板库", icon: "template", run: () => $('[data-rail="templates"]')?.click() },
      { label: "快速上手", icon: "star", run: () => window.__inkQuickStart?.() },
      { label: "页内查找", icon: "search", run: openFind },
      { label: "检查更新", icon: "refresh", run: () => checkForUpdate(true) },
      { label: "更新内容", icon: "history", run: () => window.__inkChangelog?.() },
      { label: "软件更新设置", icon: "cloud", run: () => openUpdateSourceModal() },
      { label: "启动页与默认位置", icon: "grid", run: () => openLaunchModal() },
      "-",
      { label: "新建页面", icon: "plus", run: () => newPage() },
      { label: "速记箱", icon: "sticky", run: openQuickInbox },
      { label: "标签汇总", icon: "tag", run: () => openTagSummary() },
      { label: "时间线速记…", icon: "history", run: openFragmentTimeline },
      { label: "碎片归位（合并本页文字）…", icon: "text", run: openOrganizeFragments },
      "-",
      { label: "插入表格", icon: "table", run: () => $('[data-act="table"]')?.click() },
      { label: "显示的笔记本", icon: "eyeoff", run: () => openNotebookVisibility() },
      { label: "最近删除", icon: "trash", run: () => $('[data-rail="trash"]')?.click() },
      { label: S.db.prefs.theme === "dark" ? "切换到浅色" : "切换到深色", icon: S.db.prefs.theme === "dark" ? "sun" : "moon", run: toggleTheme },
      "-",
      { label: "导出当前页面", icon: "export", run: () => $('[data-act="export"]')?.click() },
      { label: "回到桌面版布局", icon: "grid", run: () => toast("请拉宽窗口，或在大屏设备上打开") },
    ]);
  });

  $("#m-sync")?.addEventListener("click", () => openSyncModal());

  // 手机端：未开启云同步时，在列表顶部显示一条醒目引导
  const syncTip = $("#m-sync-tip");
  const refreshSyncTip = () => {
    if (!syncTip) return;
    const on = !!S.db?.prefs?.sync?.enabled;
    syncTip.hidden = on;
  };
  syncTip?.addEventListener("click", () => openSyncModal());
  refreshSyncTip();
  on("saved", refreshSyncTip);
  on("sync-settings", refreshSyncTip);
  on("page", refreshSyncTip);
  on("structure", refreshSyncTip);

  const insertItems = () => [
    { label: "新建页面", icon: "plus", run: () => newPage() },
    "-",
    { label: "录音 · AI 纪要（记录面聊）", icon: "mic", run: openRecordModal },
    "-",
    { label: quickTarget() === "inbox" ? "速记保存到：速记箱（点此改为当前页）" : "速记保存到：当前页（点此改为速记箱）", icon: "sticky", run: toggleQuickTarget },
    { label: "打开速记箱", icon: "notebook", run: openQuickInbox },
    { label: "速记时间线…", icon: "history", run: openFragmentTimeline },
    { label: "碎片归位（合并本页文字）…", icon: "sticky", run: openOrganizeFragments },
    "-",
    { label: "文本", icon: "text", run: () => $('[data-act="text"]')?.click() },
    { label: "待办清单", icon: "todo", run: () => $('[data-act="todo"]')?.click() },
    { label: "表格", icon: "table", run: () => $('[data-act="table"]')?.click() },
    { label: "图片", icon: "image", run: () => $('[data-act="image"]')?.click() },
    { label: "附件", icon: "file", run: () => $('[data-act="file"]')?.click() },
    { label: "图文块（文字 + 附件）", icon: "sticky", run: () => $('[data-act="combo"]')?.click() },
    { label: "手写", icon: "pen", run: () => $('[data-act="ink"]')?.click() },
    { label: "代码块", icon: "code", run: () => $('[data-act="code"]')?.click() },
  ];
  $("#fab")?.addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.right - 210, r.top - 6, insertItems());
  });

  bindQuickBar(insertItems);

  // 手机端：点进文字块 / 速记输入框时，软键盘弹出前后把光标所在块滚到可视区中间，避免被键盘挡住
  if (isCompact()) {
    document.addEventListener("focusin", (e) => {
      const t = e.target;
      if (!t || !(t.isContentEditable || t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (!t.closest("#blocks") && !t.closest("#quick-bar")) return;
      const nudge = () => {
        try {
          const el = t.closest(".block") || t;
          if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" });
        } catch {}
      };
      setTimeout(nudge, 260);
      setTimeout(nudge, 560);
    });
  }

  // 页面数据变化只更新标题；视图切换一律由用户动作决定（点页面卡片 / 新建页面 / 返回），
  // 不再在 page 事件里强行跳编辑 —— 那会和「点分区进页面列表」互相顶，形成来回跳。
  on("page", () => {
    syncTitle();
  });
  on("structure", () => syncTitle());

  // 点分区进入页面列表（只在笔记本视图里响应，避免在别的视图被穿透点中）。
  // 手机端点笔记本标题（.nb-head）只做展开/收起分区，不再误触发跳页面列表；
  // 进页面列表统一走：点某个分区行 / 点底部「页面」/ 系统返回。
  $("#notebook-list")?.addEventListener("click", (e) => {
    if (!isCompact()) return;
    if (document.body.dataset.view !== "notebooks") return;
    if (e.target.closest("[data-caret], .nb-actions, button, .nb-head")) return;
    if (e.target.closest(".sec")) scheduleView("pages");
  });

  // 点击页面卡片进入编辑（同样只在页面视图里响应）
  $("#page-list")?.addEventListener("click", (e) => {
    if (!isCompact()) return;
    if (document.body.dataset.view !== "pages") return;
    if (e.target.closest("button")) return;
    if (e.target.closest(".pg")) scheduleView("editor");
  });

  syncNav();
  syncTitle();
}

/* ---------- 手机端底部速记条：一条想法 = 一个文字块，回车即保存 ---------- */
function bindQuickBar(insertItems) {
  const bar = $("#quick-bar");
  const input = $("#quick-input");
  const send = $("#quick-send");
  const plus = $("#quick-insert");
  if (!bar || !input) return;
  input.placeholder = quickTarget() === "inbox" ? "记一条到速记箱，回车保存…" : "记一条，回车保存…";
  const scrollEnd = () => {
    const sc = $("#canvas-scroll");
    if (sc) setTimeout(() => { try { sc.scrollTo({ top: sc.scrollHeight, behavior: "smooth" }); } catch { sc.scrollTop = sc.scrollHeight; } }, 30);
  };
  const save = () => {
    const raw = String(input.value || "").replace(/\r/g, "").trim();
    if (!raw) { input.focus(); return; }
    const html = raw.split("\n").map((l) => (l ? `<div>${esc(l)}</div>` : "<div><br></div>")).join("");
    if (quickTarget() === "inbox") {
      // 速记箱模式：追加到速记箱页面，不切换当前页面；正在看速记箱时同步刷新画布
      const inbox = quickInboxPage();
      if (!inbox) { toast("找不到可用的收件箱分区", "err"); return; }
      input.value = "";
      appendTextToPage(inbox, html);
      if (S.pageId === inbox.id) { renderCanvas(); scrollEnd(); }
      toast("已记入速记箱", "ok");
      try { input.focus({ preventScroll: true }); } catch {}
      return;
    }
    if (!currentPage()) { toast("先选一个页面，再记这一条", "err"); return; }
    input.value = "";
    addBlock("text", {}, { html, focus: false, fresh: true });
    try { maybeAutoTitle(); } catch {}
    // 新块追加在末尾：滚到底，保持输入框聚焦便于连续记多条
    scrollEnd();
    try { input.focus({ preventScroll: true }); } catch {}
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); save(); }
  });
  send?.addEventListener("click", save);
  plus?.addEventListener("click", () => {
    const r = plus.getBoundingClientRect();
    showMenu(r.right - 210, r.top - 6, insertItems());
  });
}

function newPage() {
  // 与按钮一致：优先当前分区；没有当前分区时才用设置里的默认归属
  const sec = preferredSectionId();
  if (sec) selectSection(sec);
  $("#btn-new-page")?.click();
  scheduleView("editor", 80);
}
