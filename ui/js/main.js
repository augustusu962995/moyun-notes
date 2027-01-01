/* 应用入口：工具栏、搜索、模板、导入导出、快捷键、拖放 */

// 平台标记：Android 统一用内嵌思源黑体，避免系统字体回退造成中英混排错乱
document.documentElement.dataset.platform = /android/i.test(navigator.userAgent) ? "android" : "desktop";

import {
  S, init, allPages, currentPage, currentSection, createPage, selectPage, createNotebook, createSection, saveNow,
  markDirty, undo, redo, pushUndo, on, touchPage, getSection, applyTheme, restorePage, restoreNotebook,
} from "./store.js";
import * as api from "./api.js";
import * as ui from "./ui.js";
import * as B from "./blocks.js";
import * as T from "./table.js";
import { makeGrid } from "./grid.js";
import { initShell, syncTitle, applyInitialView } from "./shell.js";
import { initFormatBar } from "./format.js";
import { initMirror } from "./mirror.js";
import * as Ink from "./ink.js";
import { initSync, openSyncModal, pushNow } from "./sync.js";
import { initUpdater, checkForUpdate, currentVersion, openUpdateSourceModal, updateButtonClick, renderNotesHtml } from "./update.js";
import { CHANGELOG } from "./changelog.js";
import { openSettings } from "./settings.js";
import { openAiMedia, openSystemOcr } from "./ai-media.js";
import { openRecordModal, initMeeting } from "./meeting.js";
import { openTagSummary } from "./tags.js";
import { openWebClip, parseInkClipHtml, clipHtmlToPage } from "./clipper.js";
import { oneDocToImport } from "./onenote.js";
import { vaultMdToBlocks, vaultPageTitle, collectPageAssets, rewriteVaultAssetLinks } from "./importers.js";
import { initLang, tr, applyLangToDom } from "./i18n.js";
import { TEMPLATES } from "./templates.js";
import {
  getCustomTemplates, instantiateTemplate, saveCurrentPageAsTemplate,
  importPackFromFile, exportCustomPackFile, showPackShareCode, showImportCodeModal,
} from "./packs.js";
import { pageToMarkdown, pageToHtml, notebookToHtml } from "./exporters.js";
import { openFragmentTimeline, openOrganizeFragments } from "./fragments.js";
import {
  $, $$, icon, esc, toast, openModal, closeModal, confirmModal, promptModal, showMenu, debounce, fmtTime, fmtSize, stripHtml,
} from "./util.js";

/* ================= 启动 ================= */

(async function boot() {
  initMirror(); // 先挂 saved 监听：首次保存也会生成 Markdown 可读镜像
  await init();
  // 手机端：在首次绘制、启动屏淡出之前就落到启动视图（默认隐私首页），
  // 否则启动屏淡出的瞬间会露出编辑器里的空白块 / 上一页内容
  applyInitialView();
  if (S.db.prefs?.layout === "flow") document.body.dataset.layout = "flow";
  // 首次运行引导条在启动屏淡出之前就位，避免首屏出来后再跳一下
  initFirstRun();
  initLang();
  applyLangToDom();
  ui.bindSidebar();
  ui.bindPageList();
  ui.bindPanel();
  B.bindCanvas();
  initMeeting();
  bindToolbar();
  bindMenuBar();
  B.initPinchZoom();        // 触摸屏双指缩放
  $("#canvas-scroll")?.addEventListener("wheel", () => {}, { passive: true });
  bindSearch();
  bindKeys();
  bindDrop();
  bindPaste();
  bindStatus();
  ui.renderAll();
  B.growSheet();
  syncLayoutBtn();
  const firstPage = currentPage();
  document.title = firstPage ? `${firstPage.title} · 墨云笔记` : "墨云笔记 InkNote";
  // 首屏内容已经画好：移除 index.html 里的启动屏（#boot-splash），并异步补做启动时的首次落盘
  // （种子/迁移结果照样保存；不再在渲染前 await saveNow 写 4MB+ 数据+备份，导致首屏干等）
  {
    const sp = document.getElementById("boot-splash");
    if (sp) {
      sp.style.opacity = "0";
      setTimeout(() => sp.remove(), 200);
    }
  }
  setTimeout(() => { saveNow().catch(() => {}); }, 0);
  // 表格显示格式升级必须在启动拉取前完成并落盘推送，否则会被云端旧数据 reload 覆盖。
  S.migrating = true;
  try {
    const upgraded = await migrateOldTables();
    if (upgraded) {
      await saveNow();                    // 先把修复落盘
      if (S.db?.prefs?.sync?.enabled) {
        try { await pushNow(); } catch {}  // 立即推上云，避免 pull 拉到旧版
      }
    }
  } finally {
    S.migrating = false;
  }
  $("#mbar-ver")?.addEventListener("click", showChangelog);
  $("#btn-theme").onclick = toggleTheme;
  $("#btn-ws").onclick = () => {
    api.revealPath(S.ws.dir);
    toast("已打开工作区目录");
  };
  // 窄桌面窗口（≤1100px）侧栏抽屉开关：选完页面 / 点遮罩 / 按 Esc 自动收起
  {
    const btnSide = $("#btn-side");
    const setSide = (on) => document.body.classList.toggle("side-open", !!on);
    if (btnSide) btnSide.onclick = () => setSide(!document.body.classList.contains("side-open"));
    $("#side-backdrop")?.addEventListener("click", () => setSide(false));
    $("#pagelist")?.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest(".pg")) setTimeout(() => setSide(false), 80);
    });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") setSide(false); });
  }
  $$("[data-rail]").forEach((btn) => {
    btn.onclick = () => {
      const k = btn.dataset.rail;
      if (k === "search") openSearch();
      else if (k === "templates") openTemplates();
      else if (k === "trash") openTrash();
    };
  });
  initFormatBar((id) => {
    const page = currentPage();
    return page?.blocks?.find((b) => b.id === id);
  });
  // 版本号显示在菜单栏左上角 + 更新按钮提示
  currentVersion().then((v) => {
    const el = $("#mbar-ver");
    if (el) el.textContent = v ? `v${v}` : "";
    const stv = $("#st-version");
    if (stv && v) stv.textContent = `v${v}`;
    const btn = $("#update-btn");
    if (btn && v) btn.title = `更多（文件 / 同步 / 更新）· 当前 v${v}`;
  });
  initSync();
  initUpdater();
  initShell();
  window.addEventListener("resize", () => {
    B.growSheet();
    B.applyZoom(S.zoom);
    syncTitle();
  });
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  if (win && !/android/i.test(navigator.userAgent)) {
    let closing = false;
    win.onCloseRequested(async event => {
      if (!S.dirty && !S.saving) return;
      event.preventDefault();
      if (closing) return;
      closing = true;
      try {
        do { await saveNow(); } while (S.dirty);
        await win.close();
      } catch { /* save-error keeps the window open for retry */ }
      finally { closing = false; }
    }).catch(e => console.warn("close listener", e));
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && S.dirty) saveNow().catch(() => {});
  });
  window.addEventListener("beforeunload", () => {
    if (S.dirty && !S.saving) api.saveDb(JSON.stringify(S.db));
  });
})();

/* ---------- 首次运行引导条：说明可导入的文件类型，提供导入 / 新建 / 示例入口 ---------- */
function initFirstRun() {
  const bar = document.getElementById("first-run");
  if (!bar) return;
  const sync = () => {
    const done = S.db?.prefs?.onboarded === true;
    bar.hidden = done;
  };
  sync();
  on("saved", sync);
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-fr]");
    if (!btn) return;
    const k = btn.dataset.fr;
    if (k === "import") importMenu();
    else if (k === "new") ui.createPageFlow?.();
    else if (k === "demo") {
      const t = (currentPage()?.blocks || []).find((b) => b.type === "table" || b.type === "grid" || b.type === "combo");
      const el = t && document.querySelector(`.block[data-id="${t.id}"]`);
      if (el) {
        el.scrollIntoView({ block: "center", behavior: "smooth" });
        el.classList.add("is-welcome-hi");
        setTimeout(() => el.classList.remove("is-welcome-hi"), 1800);
      } else toast("这一页还没有示例：拖一个 Excel / Word 试试", "ok");
    } else if (k === "close") {
      if (S.db?.prefs) { S.db.prefs.onboarded = true; markDirty(); }
      bar.hidden = true;
    }
  });
}

/* ================= 状态联动 ================= */

function bindStatus() {
  on("page", (d) => {
    const p = currentPage();
    const mbp = $("#mbar-page");
    if (mbp) mbp.textContent = p ? p.title || "无标题页面" : "";
    document.title = p ? `${p.title || "无标题页面"} · 墨云笔记` : "墨云笔记 InkNote";
    syncTitle();
    // 自动补标题只刷新页头/列表：绝不重绘画布，否则正在输入的文字块会失焦、选区被清、手机收键盘
    if (d?.opts?.autoTitle) { ui.renderPageList(); return; }
    ui.renderSidebar();
    ui.renderPageList();
    B.renderCanvas();
    ui.renderPanel();
    B.growSheet();
    if (!d?.opts?.keepZoom) $("#canvas-scroll").scrollTop = 0;
  });
  on("structure", () => {
    ui.renderSidebar();
    ui.renderPageList();
  });
  on("dirty", () => setSave("正在记录…", true));
  on("saving", (v) => v && setSave("保存中…", true));
  on("saved", (ts) => setSave(`已保存 ${new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}`));
  on("save-error", (e) => { setSave("保存失败", true); toast(`保存失败：${e}`, "err"); });
  on("open-link", async (name) => {
    const target = allPages().find((p) => p.title === name);
    if (target) return selectPage(target.id);
    const ok = await confirmModal("页面不存在", `还没有名为「${esc(name)}」的页面，是否立即创建？`, "创建页面");
    if (ok) {
      const p = createPage(S.sectionId, { title: name, top: true });
      ui.renderAll();
      selectPage(p.id);
    }
  });
  on("table-export", ({ block, kind }) => T.exportTable(block, kind));
  on("table-rebind", (block) => {
    B.deleteBlock(block.id);
    insertTableFlow();
  });
}

function setSave(text, pending = false) {
  const el = $("#save-state");
  if (!el) return;
  el.textContent = text;
  el.style.color = pending ? "var(--gold)" : "";
}

function toggleTheme() {
  // 顶栏按钮在浅色→深色→自动之间循环
  const order = ["light", "dark", "auto"];
  const cur = S.db.prefs.theme || "light";
  const next = order[(order.indexOf(cur) + 1) % order.length];
  applyTheme(next);
  markDirty();
  $("#btn-theme").innerHTML = icon(next === "dark" ? "sun" : "moon");
  toast(tr("主题") + ": " + tr(next === "light" ? "浅色" : next === "dark" ? "深色" : "自动（跟随系统）"), "");
}

/* ================= 默认文字格式 ================= */

function openFormatModal() {
  const d = S.db.prefs.defaults || (S.db.prefs.defaults = { fontFamily: "SimSun", fontSize: 14, lineHeight: 1.6, bold: false });
  const fonts = [
    ["", "系统默认"],
    ["Segoe UI", "Segoe UI"],
    ["Microsoft YaHei UI", "微软雅黑"],
    ["DengXian", "等线"],
    ["SimSun", "宋体"],
    ["Consolas", "Consolas（等宽）"],
  ];
  const fontOpts = fonts.map(([v, n]) => `<option value="${esc(v)}" ${d.fontFamily === v ? "selected" : ""}>${esc(n)}</option>`).join("");
  const lineOpts = [1.3, 1.5, 1.6, 1.8, 2].map((v) => `<option value="${v}" ${Number(d.lineHeight || 1.6) === v ? "selected" : ""}>${v}</option>`).join("");
  openModal({
    title: "默认文字格式",
    body: `<div class="fmt-defaults">
      <p class="sync-tip">只影响之后新建的文字块和在线表格单元格；已经写好的内容不会被改动。</p>
      <label>字体<select id="df-font" class="btn">${fontOpts}</select></label>
      <label>字号（px）<input id="df-size" class="btn" type="number" min="10" max="28" step="0.5" value="${Number(d.fontSize) || 14}"></label>
      <label>行距<select id="df-line" class="btn">${lineOpts}</select></label>
      <label class="df-check"><input id="df-bold" type="checkbox" ${d.bold ? "checked" : ""}> 默认加粗</label>
      <div id="df-preview" class="df-preview">这是默认格式的预览：墨云笔记 · 示例文字 123</div>
    </div>`,
    foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">保存为默认</button>`,
    onMount: (body, foot) => {
      const font = body.querySelector("#df-font"), size = body.querySelector("#df-size");
      const line = body.querySelector("#df-line"), bold = body.querySelector("#df-bold");
      const preview = body.querySelector("#df-preview");
      const applyPreview = () => {
        preview.style.fontFamily = font.value ? `"${font.value}",sans-serif` : "inherit";
        preview.style.fontSize = `${Math.max(10, Math.min(28, Number(size.value) || 14))}px`;
        preview.style.lineHeight = line.value;
        preview.style.fontWeight = bold.checked ? "600" : "400";
      };
      [font, size, line, bold].forEach((el) => el.addEventListener("input", applyPreview));
      applyPreview();
      foot.querySelector('[data-k="cancel"]').onclick = closeModal;
      foot.querySelector('[data-k="ok"]').onclick = () => {
        S.db.prefs.defaults = {
          fontFamily: font.value,
          fontSize: Math.max(10, Math.min(28, Number(size.value) || 14)),
          lineHeight: Number(line.value) || 1.6,
          bold: bold.checked,
        };
        markDirty();
        B.renderCanvas();
        closeModal();
        toast("已保存，之后新建的文字会使用这个格式", "ok");
      };
    },
  });
}

/* ================= 工具栏 ================= */

/** 新增手写块：写入当前笔型/颜色/粗细作为块级初始值（逐笔仍可覆盖） */
function addInkBlock(pos = {}, opts = {}) {
  const st = Ink.penState();
  return B.addBlock("ink", pos, { strokes: [], color: st.color, width: st.width, ...opts });
}

/* 桌面端：画布视图（自由白板）⇄ 流式视图（单列线性，适合长文整理/阅读） */
function syncLayoutBtn() {
  const btn = $("#btn-layout");
  if (!btn) return;
  const flow = B.isFlowLayout();
  btn.classList.toggle("is-on", flow);
  btn.title = flow ? "当前：流式视图（线性整理）· 点一下切回画布（自由白板）" : "当前：画布视图（自由白板）· 点一下切到流式视图（线性整理）";
}

function toggleLayout() {
  const next = B.isFlowLayout() ? "canvas" : "flow";
  B.setLayout(next);
  syncLayoutBtn();
  toast(next === "flow"
    ? "已切到流式视图：内容块按顺序竖排，适合长文阅读与整理"
    : "已切回画布视图：自由摆放内容块", "ok");
}

function bindToolbar() {
  $("#toolbar").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    const map = {
      text: () => B.addBlock("text", {}, { focus: true, html: "" }),
      todo: () => B.addBlock("todo", {}, { items: [{ text: "", done: false }], focus: false }),
      table: (btn) => openTablePicker(btn),
      "insert-menu": (btn) => {
        const r = btn.getBoundingClientRect();
        showMenu(r.left, r.bottom + 6, [
          { label: "图片", icon: "image", run: insertImageFlow },
          { label: "附件", icon: "file", run: insertFileFlow },
          { label: "录音 · AI 纪要（记录面聊 / 会议）", icon: "mic", run: openRecordModal },
          { label: "图文块（文字 + 附件）", icon: "sticky", run: () => B.addBlock("combo", {}, { html: "", items: [], focus: true }) },
          "-",
          { label: "手写", icon: "pen", run: () => { addInkBlock({}, { focus: false }); setTimeout(() => focusInk(), 30); } },
          { label: "代码块", icon: "code", run: () => B.addBlock("code", {}, { code: "", lang: "代码" }) },
          "-",
          { label: "网页剪藏…", icon: "link", run: () => openWebClip() },
          { label: "模板库", icon: "template", run: openTemplates },
        ]);
      },
      image: insertImageFlow,
      file: insertFileFlow,
      combo: () => B.addBlock("combo", {}, { html: "", items: [], focus: true }),
      ink: () => {
        addInkBlock({}, { focus: false });
        setTimeout(() => focusInk(), 30);
      },
      code: () => B.addBlock("code", {}, { code: "", lang: "代码" }),
      undo: () => { if (!undo()) toast("没有可撤销的操作"); },
      redo: () => { if (!redo()) toast("没有可重做的操作"); },
      search: openSearch,
      template: openTemplates,
      import: importMenu,
      export: exportMenu,
      checkupd: updateButtonClick,
      sync: openSyncModal,
      print: () => window.print(),
      // 更多：文件/应用级操作的溢出菜单。工具栏只保留编辑上下文操作，
      // 这些低频全局功能收进来，点一下即弹菜单，功能不消失。
      more: (btn) => {
        const r = btn.getBoundingClientRect();
        // 这里只放「高频快捷入口」；导入/导出/打印/云同步设置统一收在顶部「文件」菜单，避免两处重复
        // 与左上角「菜单」分工：这里只放内容/编辑类低频功能，文件/视图/设置/更新都在「菜单」
        showMenu(r.right - 210, r.bottom + 6, [
          { label: "模板库", icon: "template", run: openTemplates },
          { label: "标签汇总", icon: "tag", run: () => openTagSummary() },
          { label: "最近删除", icon: "trash", run: openTrash },
          "-",
          { label: "系统 OCR（图片转文字）", icon: "image", run: openSystemOcr },
          { label: "录音 · AI 纪要（记录面聊）", icon: "mic", run: openRecordModal },
          { label: "AI 识别（语音 / 截图）", icon: "sticky", run: () => openAiMedia("vision") },
        ]);
      },
      layout: toggleLayout,
      "zoom-in": () => B.applyZoom(S.zoom * 1.12),
      "zoom-out": () => B.applyZoom(S.zoom / 1.12),
      "zoom-reset": () => { B.applyZoom(1); fitWidth(); },
      panel: () => ui.togglePanel(),
    };
    map[act]?.(btn);
  });
}

/* ================= 顶部菜单栏 ================= */

function bindMenuBar() {
  const bar = $("#mbar");
  if (!bar) return;
  bar.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-menu]");
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const menus = {
      // 「≡ 菜单」：原来 7 个顶部菜单收拢成一个，按常用程度分组，一屏可及
      all: [
        { label: "新建页面", icon: "plus", run: () => { ui.createPageFlow?.(); } },
        { label: "新建笔记本", icon: "notebook", run: () => ui.addNotebookFlow?.() },
        { label: "新建分区", icon: "sticky", run: () => ui.addSectionFlow?.(S.notebookId) },
        "-",
        { label: "导入…", icon: "import", run: importMenu },
        { label: "导出…", icon: "export", run: exportMenu },
        { label: "打印…", icon: "printer", run: () => window.print() },
        { label: "网页剪藏…", icon: "link", run: () => openWebClip() },
        "-",
        { label: "云同步与配对…", icon: "cloud", run: openSyncModal },
        { label: "设置…", icon: "grid", run: openSettings },
        { label: "启动页与默认位置…", icon: "grid", run: () => ui.openLaunchModal() },
        { label: "默认文字格式…", icon: "text", run: openFormatModal },
        { label: "软件更新设置…", icon: "refresh", run: () => openUpdateSourceModal() },
        { label: "检查更新", icon: "refresh", run: () => checkForUpdate(true) },
        { label: "更新内容", icon: "history", run: showChangelog },
        "-",
        { label: "流式视图（线性整理）", icon: "text", run: () => { B.setLayout("flow"); syncLayoutBtn(); } },
        { label: "画布视图（自由白板）", icon: "grid", run: () => { B.setLayout("canvas"); syncLayoutBtn(); } },
        { label: "切换主题", icon: "moon", run: toggleTheme },
        { label: "右侧面板", icon: "history", run: () => ui.togglePanel() },
        { label: "打开工作区目录", icon: "folder", run: () => $("#btn-ws")?.click() },
        { label: "显示/隐藏笔记本", icon: "eyeoff", run: () => ui.openNotebookVisibility() },
        "-",
        { label: "快速上手", icon: "star", run: showQuickStart },
        { label: "快捷键", icon: "text", run: showShortcuts },
        { label: "关于墨云笔记", icon: "page", run: showAbout },
      ],
      file: [
        { label: "新建笔记本", icon: "plus", run: () => ui.addNotebookFlow?.() },
        { label: "新建分区", icon: "sticky", run: () => ui.addSectionFlow?.(S.notebookId) },
        { label: "网页剪藏…", icon: "link", run: () => openWebClip() },
        { label: "导入…", icon: "import", run: importMenu },
        { label: "导出…", icon: "export", run: exportMenu },
        { label: "打印…", icon: "printer", run: () => window.print() },
        "-",
        { label: "设置…", icon: "grid", run: openSettings },
        { label: "显示/隐藏笔记本", icon: "eyeoff", run: () => ui.openNotebookVisibility() },
        { label: "默认文字格式…", icon: "text", run: openFormatModal },
        { label: "启动页与默认位置…", icon: "grid", run: () => ui.openLaunchModal() },
        { label: "云同步设置", icon: "cloud", run: openSyncModal },
        { label: "软件更新设置…", icon: "refresh", run: () => openUpdateSourceModal() },
      ],
      home: [
        { label: "新建页面", icon: "plus", run: () => { ui.createPageFlow?.(); } },
        { label: "时间线速记…", icon: "history", run: openFragmentTimeline },
        { label: "碎片归位（合并本页文字）…", icon: "sticky", run: openOrganizeFragments },
        "-",
        { label: "插入文本", icon: "text", run: () => B.addBlock("text", {}, { focus: true, html: "" }) },
        "-",
        { label: "撤销 (Ctrl+Z)", icon: "undo", run: () => undo() },
        { label: "重做 (Ctrl+Y)", icon: "redo", run: () => redo() },
      ],
      insert: [
        { label: "文本", icon: "text", run: () => B.addBlock("text", {}, { focus: true, html: "" }) },
        { label: "待办清单", icon: "todo", run: () => B.addBlock("todo", {}, { items: [{ text: "", done: false }] }) },
        { label: "表格（选择行列）", icon: "table", run: () => openTablePicker(document.querySelector('[data-act="table"]')) },
        { label: "导入本地表格…", icon: "import", run: insertTableFlow },
        { label: "图片", icon: "image", run: insertImageFlow },
        { label: "附件", icon: "file", run: insertFileFlow },
        { label: "录音 · AI 纪要（记录面聊 / 会议）", icon: "mic", run: openRecordModal },
        { label: "图文块（文字 + 附件）", icon: "sticky", run: () => B.addBlock("combo", {}, { html: "", items: [], focus: true }) },
        { label: "手写", icon: "pen", run: () => addInkBlock() },
        { label: "代码块", icon: "code", run: () => B.addBlock("code", {}, { code: "", lang: "代码" }) },
      ],
      draw: [
        { label: "新增手写区域", icon: "pen", run: () => addInkBlock() },
      ],
      history: [
        { label: "最近删除（页面/笔记本）", icon: "trash", run: openTrash },
        { label: "页面历史版本", icon: "history", run: () => ui.togglePanel() },
      ],
      view: [
        { label: "流式视图（线性整理）", icon: "text", run: () => { B.setLayout("flow"); syncLayoutBtn(); } },
        { label: "画布视图（自由白板）", icon: "grid", run: () => { B.setLayout("canvas"); syncLayoutBtn(); } },
        "-",
        { label: "切换主题", icon: "moon", run: toggleTheme },
        { label: "右侧面板", icon: "history", run: () => ui.togglePanel() },
        "-",
        { label: "适应窗口", icon: "zoom", run: () => { B.applyZoom(1); fitWidth(); } },
      ],
      help: [
        { label: "快速上手", icon: "star", run: showQuickStart },
        { label: "快捷键", icon: "text", run: showShortcuts },
        { label: "更新内容", icon: "history", run: showChangelog },
        { label: "关于墨云笔记", icon: "page", run: showAbout },
      ],
    };
    showMenu(r.left, r.bottom + 2, menus[btn.dataset.menu] || []);
  });
}

/** 更新内容：点右上角版本号（或菜单）打开，按版本从新到旧列出内置变更记录 */
function showChangelog() {
  const list = (Array.isArray(CHANGELOG) ? CHANGELOG : []).filter((e) => e && e.version && e.notes);
  const body = list.length
    ? `<div class="changelog-list">${list.map((e) =>
        `<section class="upd-ver"><h4 class="upd-ver-title">v${esc(e.version)}${e.date ? `<span class="upd-ver-date">${esc(e.date)}</span>` : ""}</h4><div class="upd-ver-body">${renderNotesHtml(e)}</div></section>`
      ).join("")}</div>`
    : `<div class="doc-empty">暂无更新记录</div>`;
  openModal({
    title: "更新内容",
    wide: true,
    body: `<p class="changelog-tip">按版本从新到旧排列。更早的记录见项目根目录 CHANGELOG.md。</p>${body}`,
    foot: `<button class="btn primary" data-k="ok">关闭</button>`,
    onMount: (b, f) => (f.querySelector('[data-k="ok"]').onclick = () => closeModal()),
  });
}
window.__inkChangelog = showChangelog;

function showQuickStart() {  // 也供手机「更多」菜单调用（shell.js）
  openModal({
    title: "快速上手",
    wide: true,
    body: `<div class="quickstart">
      <div class="qs-item"><b>导入文件</b><p>把 .xlsx / .xls / .csv / .docx / .one 文件拖进页面，或点菜单 → 导入…。表格会转成可编辑的在线表格（支持嵌套），Word 与 OneNote 内容会转成可编辑笔记。</p></div>
      <div class="qs-item"><b>编辑页面</b><p>点页面空白处写字；选中文字后可用上方格式条调整字号、颜色和对齐。顶部「插入」里是图片、附件、录音、手写和代码块。</p></div>
      <div class="qs-item"><b>多设备同步（可选）</b><p>点顶部 ☁，用「和另一台设备配对」把另一台设备连上，或选择坚果云 / 腾讯云连接云端。不开启同步时，笔记只保存在本机。</p></div>
      <p class="qs-foot-tip">标签汇总、模板库、视图切换等在工具栏右侧「更多」里。</p>
    </div>`,
    foot: `<button class="btn primary" data-k="ok">知道了</button>`,
    onMount: (b, f) => (f.querySelector('[data-k="ok"]').onclick = () => closeModal()),
  });
}

window.__inkQuickStart = () => showQuickStart();
function showShortcuts() {
  openModal({
    title: "快捷键",
    body: `<div style="font-size:13px;line-height:2">
      Ctrl+T 插入本地表格 · Ctrl+F 全局搜索 · Ctrl+Z/Y 撤销/重做<br>
      Ctrl+B/I/U 加粗/斜体/下划线 · Ctrl+S 立即保存<br>
      空格+拖拽 平移画布 · Ctrl+滚轮 缩放
    </div>`,
    foot: `<button class="btn" data-k="ok">知道了</button>`,
    onMount: (b, f) => (f.querySelector('[data-k="ok"]').onclick = () => closeModal()),
  });
}

async function showAbout() {
  const v = await api.appVersion().catch(() => "");
  openModal({
    title: "关于墨云笔记",
    body: `<div style="font-size:13px;line-height:1.9">
      墨云笔记 InkNote v${v}<br>
      本地优先的笔记软件：笔记本 / 分区 / 页面，支持文字、表格、手写、录音和附件。<br>
      可导入 Word / Excel / OneNote；同步可选坚果云 WebDAV、腾讯云 COS，或与另一台设备配对。<br>
      <span style="color:var(--muted);font-size:12px">数据目录：${esc(S.ws?.dir || "")}</span>
    </div>`,
    foot: `<button class="btn" data-k="ok">关闭</button>`,
    onMount: (b, f) => (f.querySelector('[data-k="ok"]').onclick = () => closeModal()),
  });
}

function fitWidth() {
  const scroll = $("#canvas-scroll");
  const sheet = $("#sheet");
  const avail = scroll.clientWidth - 60;
  const z = Math.min(1.1, Math.max(0.6, avail / sheet.offsetWidth));
  B.applyZoom(z);
}

function focusInk() {
  const el = document.querySelector(".block.is-active canvas");
  el?.focus();
}

/* ---------------- 插入：表格 ---------------- */

function importError(message, fileName = "") {
  openModal({
    title: "这个表格没能读出来",
    body: `<div style="font-size:13px;line-height:1.85">
      <p style="margin:0 0 10px">${fileName ? `文件：<b>${esc(fileName)}</b><br>` : ""}错误信息：<span style="color:var(--danger)">${esc(message)}</span></p>
      <p style="margin:0 0 6px"><b>可以这样处理：</b></p>
      <ul style="margin:0;padding-left:20px;color:var(--ink-2)">
        <li>文件被加密或设置了打开密码 → 先在 Excel 里去掉密码另存</li>
        <li>文件正在被 Excel 占用 → 关闭 Excel 再试</li>
        <li>老版 <code>.xls</code> → 在 Excel 里「另存为 .xlsx」，还能保留底色与合并</li>
        <li>文件很大（几万行）→ 只会载入前 3000 行 × 120 列</li>
      </ul>
    </div>`,
    foot: `<button class="btn" data-k="ok">知道了</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="ok"]').onclick = () => closeModal();
    },
  });
}

/* ================= 插入在线表格 ================= */

function insertGrid(rows, cols) {
  // 宽度跟纸张可用宽度走，像 OneNote 那样一插就铺满版心
  const avail = document.querySelector("#blocks")?.clientWidth || 640;
  const w = Math.max(460, Math.min(880, Math.round(avail - 4)));
  const b = B.addBlock("grid", { w }, makeGrid(rows, cols));
  if (!b) return;
  toast(`已插入 ${rows} × ${cols} 表格，可直接输入`, "ok");
  setTimeout(() => {
    B.growSheet();
    const el = document.querySelector(`.block[data-id="${b.id}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    const td = el?.querySelector('td[data-r="0"][data-c="0"]');
    td?.focus({ preventScroll: true });
  }, 60);
}

function openTablePicker(anchor) {
  document.querySelector(".table-picker")?.remove();
  const ROWS = 8, COLS = 8;
  const pop = document.createElement("div");
  pop.className = "table-picker";
  const cells = Array.from({ length: ROWS * COLS }, (_, i) => {
    const r = Math.floor(i / COLS) + 1, c = (i % COLS) + 1;
    return `<div class="tp-cell" data-r="${r}" data-c="${c}"></div>`;
  }).join("");
  pop.innerHTML = `
    <div class="tp-title">插入表格</div>
    <div class="tp-grid">${cells}</div>
    <div class="tp-label">选择行列数</div>
    <div class="tp-foot">
      <div class="tp-item" data-t="custom">${icon("plus")}<span>自定义行列…</span></div>
      <div class="tp-item" data-t="import">${icon("table")}<span>导入 Excel / CSV 文件…</span></div>
    </div>`;
  document.body.appendChild(pop);

  const label = pop.querySelector(".tp-label");
  const cellEls = [...pop.querySelectorAll(".tp-cell")];
  let cur = { r: 0, c: 0 };
  const paint = (r, c) => {
    cur = { r, c };
    cellEls.forEach((el) => el.classList.toggle("on", +el.dataset.r <= r && +el.dataset.c <= c));
    label.textContent = r && c ? `${r} × ${c} 表格` : "选择行列数";
  };

  const box = anchor?.getBoundingClientRect();
  const hasAnchor = !!box && box.width > 0;
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let left = hasAnchor ? box.left + box.width / 2 - w / 2 : (innerWidth - w) / 2;
  let top = hasAnchor ? box.bottom + 6 : 120;
  left = Math.max(8, Math.min(left, innerWidth - w - 8));
  if (top + h > innerHeight - 8) top = Math.max(8, (hasAnchor ? box.top : 120) - h - 6);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;

  const close = () => {
    pop.remove();
    document.removeEventListener("pointerdown", outside, true);
    document.removeEventListener("keydown", esc, true);
  };
  const outside = (ev) => { if (!pop.contains(ev.target)) close(); };
  const esc = (ev) => { if (ev.key === "Escape") close(); };

  pop.addEventListener("mouseover", (e) => {
    const c = e.target.closest(".tp-cell");
    if (c) paint(+c.dataset.r, +c.dataset.c);
  });
  pop.addEventListener("click", (e) => {
    const c = e.target.closest(".tp-cell");
    if (c) { close(); insertGrid(+c.dataset.r, +c.dataset.c); return; }
    const item = e.target.closest(".tp-item");
    if (!item) return;
    const t = item.dataset.t;
    close();
    if (t === "custom") customTableDialog();
    if (t === "import") insertTableFlow();
  });

  setTimeout(() => {
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", esc, true);
  }, 0);
  paint(0, 0);
}

function customTableDialog() {
  openModal({
    title: "插入表格",
    body: `<div style="display:flex;gap:16px">
      <label style="flex:1;display:block;font-size:12px;color:var(--muted)">行数
        <input id="ct-r" type="number" min="1" max="200" value="5"
          style="width:100%;margin-top:6px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:inherit;font-size:14px;outline:none"/>
      </label>
      <label style="flex:1;display:block;font-size:12px;color:var(--muted)">列数
        <input id="ct-c" type="number" min="1" max="20" value="4"
          style="width:100%;margin-top:6px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:inherit;font-size:14px;outline:none"/>
      </label>
    </div>
    <p style="font-size:12px;color:var(--muted);margin:12px 0 0">最多 200 行 × 20 列；插入后 Tab 逐格前进、Enter 换行，可直接粘贴 Excel 区域。</p>`,
    foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">插入</button>`,
    onMount: (body, foot) => {
      const ri = body.querySelector("#ct-r");
      const ci = body.querySelector("#ct-c");
      ri.focus();
      ri.select();
      const done = () => {
        const r = Math.min(200, Math.max(1, parseInt(ri.value, 10) || 1));
        const c = Math.min(20, Math.max(1, parseInt(ci.value, 10) || 1));
        closeModal();
        insertGrid(r, c);
      };
      foot.querySelector('[data-k="ok"]').onclick = done;
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      body.querySelectorAll("input").forEach((el) => {
        el.addEventListener("keydown", (e) => { if (e.key === "Enter") done(); });
      });
    },
  });
}

async function insertTableFlow() {
  const path = await api.pickFile({
    filters: [{ name: "表格文件", extensions: ["xlsx", "xls", "xlsm", "ods", "csv", "tsv"] }],
  });
  if (!path) return;
  try {
    const data = await api.importTable(path);
    const mode = await askTableMode(data.name);
    if (!mode) return;
    const extra = T.tableBlockFromData(data, { mode });
    try {
      const meta = await api.importAsset(path);
      extra.source = { ...(extra.source || {}), asset: meta.asset };
    } catch {}
    B.addBlock("table", {}, extra);
    toast(`已插入「${data.name}」，共 ${data.sheets.length} 个工作表`, "ok");
  } catch (e) {
    importError(String(e), path.split(/[\\/]/).pop());
  }
}

function askTableMode(name) {
  return new Promise((resolve) => {
    openModal({
      title: "插入本地表格",
      body: `<div style="font-size:13px;line-height:1.9">
        <p style="margin:0 0 10px">将「<b>${esc(name)}</b>」渲染成页面内的表格预览，行列结构、表头与底色都会保留。</p>
        <label style="display:flex;gap:9px;align-items:flex-start;padding:10px;border:1px solid var(--line);border-radius:9px;margin-bottom:8px;cursor:pointer">
          <input type="radio" name="tmode" value="embed" checked style="margin-top:3px"/>
          <span><b>嵌入副本</b><br><span style="color:var(--muted);font-size:12px">内容固定保存在笔记里，源文件改动不影响。</span></span>
        </label>
        <label style="display:flex;gap:9px;align-items:flex-start;padding:10px;border:1px solid var(--line);border-radius:9px;cursor:pointer">
          <input type="radio" name="tmode" value="link" style="margin-top:3px"/>
          <span><b>关联源文件</b><br><span style="color:var(--muted);font-size:12px">源文件更新后，点预览区「刷新」即可同步最新数据。</span></span>
        </label>
      </div>`,
      foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">插入并预览</button>`,
      onMount: (body, foot) => {
        foot.querySelector('[data-k="ok"]').onclick = () => {
          const v = body.querySelector('input[name="tmode"]:checked').value;
          closeModal();
          resolve(v);
        };
        foot.querySelector('[data-k="cancel"]').onclick = () => { closeModal(); resolve(null); };
      },
    });
  });
}

/* ---------------- 插入：图片 / 附件 ---------------- */

async function insertImageFlow() {
  const path = await api.pickFile({ filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }] });
  if (!path) return;
  try {
    const meta = await api.importAsset(path);
    const nb = B.addBlock("image", {}, { ...(meta.asset ? { asset: meta.asset } : { dataUrl: meta.data_url }), caption: "", w: 440 });
    if (nb) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" });
  } catch (e) { toast(String(e), "err"); }
}

async function insertFileFlow() {
  const path = await api.pickFile({ filters: [{ name: "所有文件", extensions: ["*"] }] });
  if (!path) return;
  try {
    const meta = await api.importAsset(path);
    const ext = (meta.name.split(".").pop() || "").toLowerCase();
    if (ext === "docx") {
      const doc = await api.readDocx(await api.assetPath(meta.asset));
      const nb = B.addBlock("doc", {}, {
        asset: meta.asset, name: meta.name, size: meta.size,
        html: doc.html, plain: doc.plain, w: 700, h: 460,
        source: { path, asset: meta.asset, ext },
      });
      if (nb) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" });
      return;
    }
    if (ext === "doc") {
      toast("老版 .doc 无法预览，建议在 Word 里另存为 .docx", "err");
    }
    const nb = B.addBlock("file", {}, { asset: meta.asset, name: meta.name, size: meta.size, displaySize: fmtSize(meta.size) });
    if (nb) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" });
  } catch (e) { toast(String(e), "err"); }
}

/* ================= 最近删除 ================= */

function openTrash() {
  const list = S.db.trashed || [];
  openModal({
    title: "最近删除",
    body: list.length
      ? `<div style="display:flex;flex-direction:column;gap:8px">${list
          .map((t, i) => {
            const isNb = t.kind === "notebook";
            const title = isNb ? `📓 ${t.notebook?.name || "笔记本"}` : (t.page?.title || "无标题页面");
            const sub = isNb
              ? `整本笔记本 · ${Object.keys(t.pages || {}).length} 个页面 · 删除于 ${fmtTime(t.at)}`
              : `删除于 ${fmtTime(t.at)} · ${(t.page?.blocks || []).length} 个内容块`;
            return `<div style="display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:9px;padding:9px 12px">
              <div style="flex:1;min-width:0">
                <div style="font-weight:600;font-size:13px">${esc(title)}</div>
                <div style="font-size:11.5px;color:var(--muted)">${esc(sub)}</div>
              </div>
              <button class="btn" data-restore="${i}">恢复</button>
              <button class="btn danger" data-purge="${i}">彻底删除</button>
            </div>`;
          })
          .join("")}</div>`
      : `<div style="padding:26px;text-align:center;color:var(--muted)">回收站是空的</div>`,
    foot: `<button class="btn" data-k="close">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="close"]').onclick = () => closeModal();
      body.querySelectorAll("[data-restore]").forEach((b) => {
        b.onclick = () => {
          const idx = Number(b.dataset.restore);
          const entry = S.db.trashed[idx];
          if (entry?.kind === "notebook") {
            restoreNotebook(idx);
            closeModal();
            ui.renderAll();
            toast("已恢复整本笔记本", "ok");
            return;
          }
          restorePage(idx);
          closeModal();
          ui.renderAll();
          toast("已恢复页面", "ok");
        };
      });
      body.querySelectorAll("[data-purge]").forEach((b) => {
        b.onclick = async () => {
          const idx = Number(b.dataset.purge);
          const ok = await confirmModal("彻底删除", "此操作不可撤销，确定要永久删除这个页面吗？", "永久删除", true);
          if (!ok) return;
          S.db.trashed.splice(idx, 1);
          markDirty();
          closeModal();
          openTrash();
        };
      });
    },
  });
}

/* ================= 搜索 ================= */

let searchHits = [];
let searchIdx = 0;

function closeSearch() {
  const ov = $("#search-overlay");
  if (ov) ov.hidden = true;
}

function openSearch() {
  const ov = $("#search-overlay");
  if (ov) ov.hidden = false;
  const input = $("#search-input");
  input.value = "";
  input.focus();
  renderFilters();
  runSearch("");
}

function renderFilters() {
  const opts = [
    ["all", "全部"],
    ["title", "标题"],
    ["text", "正文"],
    ["table", "表格单元格"],
    ["tag", "标签"],
  ];
  $("#search-filters").innerHTML = opts
    .map(([k, label]) => `<span class="sf ${S.searchFilter === k ? "is-on" : ""}" data-f="${k}">${label}</span>`)
    .join("");
  $$("#search-filters .sf").forEach((el) => {
    el.onclick = () => { S.searchFilter = el.dataset.f; renderFilters(); runSearch($("#search-input").value); };
  });
}

const mark = (text, q) => {
  if (!q) return esc(text);
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(text);
  return esc(text.slice(0, i)) + "<mark>" + esc(text.slice(i, i + q.length)) + "</mark>" + esc(text.slice(i + q.length));
};

function runSearch(q) {
  const query = q.trim();
  searchHits = [];
  if (query) {
    for (const p of allPages()) {
      const text = ui.pageText(p);
      const titleHit = (p.title || "").toLowerCase().includes(query.toLowerCase());
      const textHit = text.toLowerCase().includes(query.toLowerCase());
      const blockTagHit = (p.blocks || []).some((b) => (b.tags || []).some((t) => String(t).toLowerCase().includes(query.toLowerCase())));
      const tagHit = (p.tags || []).some((t) => t.toLowerCase().includes(query.toLowerCase())) || blockTagHit;
      const tableHit = (p.blocks || []).some((b) => b.type === "table" && b.sheets?.some((s) => s.rows.some((r) => r.some((c) => String(c).toLowerCase().includes(query.toLowerCase())))));
      const f = S.searchFilter;
      const pass = f === "all" ? titleHit || textHit || tagHit : f === "title" ? titleHit : f === "text" ? textHit : f === "table" ? tableHit : tagHit;
      if (!pass) continue;
      const idx = text.toLowerCase().indexOf(query.toLowerCase());
      let snippet = idx >= 0 ? text.slice(Math.max(0, idx - 24), idx + 46) : text.slice(0, 70);
      // 只命中行内标签时：用带这个标签的那一段文字做摘要，而不是页面开头
      if (idx < 0 && blockTagHit) {
        const hitB = (p.blocks || []).find((b) => (b.tags || []).some((t) => String(t).toLowerCase().includes(query.toLowerCase())));
        if (hitB) {
          const bt = hitB.type === "todo" ? (hitB.items || []).map((i) => i.text || "").filter(Boolean).join("；") : stripHtml(hitB.html || "");
          snippet = `[${(hitB.tags || []).join(" / ")}] ${bt.replace(/\s+/g, " ").trim()}`.slice(0, 90);
        }
      }
      searchHits.push({ page: p, snippet, inTitle: titleHit, inTable: tableHit, inTag: tagHit });
    }
    searchHits.sort((a, b) => (b.inTitle - a.inTitle) || (b.page.updated - a.page.updated));
  }
  searchIdx = 0;
  $("#search-stat").textContent = query ? `${searchHits.length} 条结果` : "输入关键词开始搜索";
  $("#search-results").innerHTML = query
    ? searchHits.length
      ? searchHits
          .map(
            (h, i) => `<div class="sr ${i === 0 ? "is-on" : ""}" data-i="${i}">
              <div class="sr-top"><span class="sr-title">${mark(h.page.title || "无标题页面", query)}</span>
              <span class="sr-path">${esc(getNotebookName(h.page))} / ${esc(getSection(h.page.sectionId)?.name || "")}</span></div>
              <div class="sr-snip">${h.inTable ? "表格：" : ""}${mark(h.snippet, query)}</div>
            </div>`
          )
          .join("")
      : `<div class="search-none">没有找到「${esc(query)}」<br><span style="font-size:11.5px">试试更短的关键词，或切换上方筛选条件</span></div>`
    : `<div class="search-none">搜索标题、正文、表格单元格与标签<br><span style="font-size:11.5px">例如「铜火锅」「Q1」「重要」</span></div>`;
  $$("#search-results .sr").forEach((el) => {
    el.onclick = () => openHit(Number(el.dataset.i));
  });
}

function getNotebookName(page) {
  return S.db.notebooks.find((n) => n.id === page.notebookId)?.name || "";
}

function openHit(i) {
  const hit = searchHits[i];
  if (!hit) return;
  closeSearch();
  selectPage(hit.page.id);
  setTimeout(() => {
    const q = $("#search-input").value.trim().toLowerCase();
    const block = (hit.page.blocks || []).find((b) => {
      const t = b.type === "text" ? stripHtml(b.html || "") : b.type === "code" ? b.code : b.type === "table" ? JSON.stringify(b.sheets) : "";
      return t && t.toLowerCase().includes(q);
    });
    if (block) {
      const el = document.querySelector(`.block[data-id="${block.id}"]`);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      el?.classList.add("is-active");
    }
  }, 60);
}

function bindSearch() {
  const input = $("#search-input");
  input.addEventListener("input", debounce((e) => runSearch(e.target.value), 110));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeSearch(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!searchHits.length) return;
      searchIdx = (searchIdx + (e.key === "ArrowDown" ? 1 : -1) + searchHits.length) % searchHits.length;
      $$("#search-results .sr").forEach((el, i) => el.classList.toggle("is-on", i === searchIdx));
      $$("#search-results .sr")[searchIdx]?.scrollIntoView({ block: "nearest" });
    }
    if (e.key === "Enter") openHit(searchIdx);
  });
  $("#search-overlay").addEventListener("click", (e) => {
    if (e.target.id === "search-overlay") closeSearch();
  });
  $("#search-close")?.addEventListener("click", closeSearch);
}

/* ================= 模板 ================= */

function useTemplate(name, blocks) {
  // 与「新建页面」一致：落在当前所在分区（没有当前分区时才回退到设置里的默认归属）
  const p = createPage(ui.preferredSectionId() || S.sectionId, { title: name, blocks, tags: [] });
  closeModal();
  ui.renderAll();
  selectPage(p.id);
  toast(`已用「${name}」模板创建页面`, "ok");
}

function openTemplates() {
  const custom = getCustomTemplates();
  openModal({
    title: "模板库",
    wide: true,
    body: `<div class="tpl-tools">
        <span class="tpl-tools-hint">自定义模板 / 主题可打包成 <b>.inkpack.json</b> 或分享码分享给朋友</span>
        <span class="grow"></span>
        <button class="btn" data-tpl="save">${icon("plus")}保存当前页为模板</button>
        <button class="btn" data-tpl="import">${icon("import")}导入模板/主题包…</button>
        <button class="btn" data-tpl="import-code">${icon("link")}导入分享码…</button>
        <button class="btn" data-tpl="export">${icon("download")}导出我的包</button>
        <button class="btn" data-tpl="share">${icon("export")}分享码</button>
      </div>
      <div class="tpl-sec-title">内置模板 <span>${TEMPLATES.length}</span></div>
      <div class="tpl-grid">${TEMPLATES.map(
        (t, i) => `<div class="tpl-card" data-kind="b" data-i="${i}">
          <div class="tpl-ico">${icon(t.icon)}</div>
          <div class="tpl-name">${esc(t.name)}</div>
          <div class="tpl-desc">${esc(t.desc)}</div>
        </div>`
      ).join("")}</div>
      <div class="tpl-sec-title">我的模板 <span>${custom.length}</span></div>
      ${custom.length
        ? `<div class="tpl-grid">${custom.map(
            (t) => `<div class="tpl-card" data-kind="c" data-id="${esc(t.id)}">
              <button class="tpl-del" data-del="${esc(t.id)}" title="删除这个模板">${icon("close")}</button>
              <div class="tpl-ico">${icon(t.icon || "template")}</div>
              <div class="tpl-name">${esc(t.name)}</div>
              <div class="tpl-desc">${esc(t.desc || "自定义模板")}</div>
            </div>`
          ).join("")}</div>`
        : `<div class="tpl-empty">还没有自定义模板：点上方「保存当前页为模板」，或导入模板包 / 分享码。</div>`}`,
    foot: `<button class="btn" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      const refresh = () => { closeModal(); openTemplates(); };
      body.querySelectorAll('.tpl-card[data-kind="b"]').forEach((card) => {
        card.onclick = () => {
          const t = TEMPLATES[Number(card.dataset.i)];
          if (t) useTemplate(t.name, t.build());
        };
      });
      body.querySelectorAll('.tpl-card[data-kind="c"]').forEach((card) => {
        card.onclick = (e) => {
          if (e.target.closest && e.target.closest("[data-del]")) return;
          const t = getCustomTemplates().find((x) => x.id === card.dataset.id);
          if (t) useTemplate(t.name, instantiateTemplate(t));
        };
      });
      body.querySelectorAll("[data-del]").forEach((btn) => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          const id = btn.dataset.del;
          const t = getCustomTemplates().find((x) => x.id === id);
          if (!t) return;
          const yes = await confirmModal("删除模板", `确定删除自定义模板「${esc(t.name)}」吗？<br><span class="set-desc">不会影响已经用它创建的页面。</span>`, "删除", true);
          if (yes) {
            S.db.prefs.customTemplates = getCustomTemplates().filter((x) => x.id !== id);
            markDirty();
            toast(`已删除模板「${t.name}」`, "ok");
          }
          refresh();
        };
      });
      const on = (k, fn) => { const b = body.querySelector(`[data-tpl="${k}"]`); if (b) b.onclick = fn; };
      on("save", async () => { await saveCurrentPageAsTemplate(); refresh(); });
      on("import", async () => { const sum = await importPackFromFile(); if (sum) refresh(); });
      on("import-code", () => { closeModal(); showImportCodeModal(() => openTemplates()); });
      on("export", async () => { await exportCustomPackFile(); });
      on("share", () => { closeModal(); showPackShareCode(); });
    },
  });
}

/* ================= 导入 ================= */

function importMenu() {
  openModal({
    title: "导入",
    body: `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
      ${[
        ["md", "Markdown / 文本", "把 .md / .txt 拆成文本块、待办、代码与表格", "text"],
        ["webclip", "网页剪藏", "粘贴网页链接，正文 / 表格 / 图片存进新页面", "link"],
        ["table", "本地表格", "把 Excel / CSV 导入为新页面（内嵌预览）", "table"],
        ["onenote", "OneNote 源文件 (.one)", "直接读取 .one 分区：页面、文字、列表、表格与图片", "notebook"],
        ["obsidian", "Obsidian 仓库", "选仓库文件夹：Markdown 笔记按目录归档，图片转附件", "folder"],
        ["notion", "Notion 导出 ZIP", "选 Notion「导出 → Markdown & CSV」的 ZIP 包", "export"],
        ["paste", "粘贴表格", "从 Excel/WPS 复制单元格后 Ctrl+V 直接粘贴", "import"],
      ]
        .map(
          ([k, name, desc, ico]) => `<div class="tpl-card" data-k="${k}">
            <div class="tpl-ico">${icon(ico)}</div>
            <div class="tpl-name">${name}</div>
            <div class="tpl-desc">${desc}</div>
          </div>`
        )
        .join("")}
    </div>`,
    foot: `<button class="btn" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      body.querySelectorAll(".tpl-card").forEach((card) => {
        card.onclick = async () => {
          const k = card.dataset.k;
          closeModal();
          if (k === "md") importMarkdown();
          else if (k === "webclip") openWebClip();
          else if (k === "table") importTableAsPage();
          else if (k === "onenote") importOneFlow();
          else if (k === "obsidian") importVaultFlow("obsidian");
          else if (k === "notion") importVaultFlow("notion");
          else toast("复制 Excel 单元格后，在页面空白处按 Ctrl+V");
        };
      });
    },
  });
}

/* ================= 剪贴板网页剪藏（浏览器扩展 → Ctrl+V） ================= */

async function clipFromClipboard(clip) {
  try {
    toast("正在整理剪贴板里的网页…");
    const out = await clipHtmlToPage(clip.html, clip.url || "", {
      title: clip.title || "",
      includeImages: clip.withImages !== false,
    });
    const short = out.title.length > 16 ? `${out.title.slice(0, 16)}…` : out.title;
    const extra = out.images ? `、${out.images} 张图片` : "";
    const failed = out.imagesFailed ? `（${out.imagesFailed} 张图片下载失败）` : "";
    toast(`已剪藏「${short}」：${out.blocks} 个内容块${extra}${failed}`, "ok");
  } catch (e) {
    toast(`剪贴板网页剪藏失败：${String(e?.message || e)}`, "err");
  }
}

/* ================= OneNote .one 导入 ================= */

async function importOneFlow() {
  const path = await api.pickFile({ filters: [{ name: "OneNote 源文件", extensions: ["one"] }] });
  if (!path) return;
  const fileName = path.split(/[\\/]/).pop() || "导入.one";
  toast("正在读取 OneNote 文件…");
  try {
    const doc = await api.importOne(path);
    finishOneImport(doc, fileName);
  } catch (e) {
    importOneError(String(e?.message || e), fileName);
  }
}

function finishOneImport(doc, fileName) {
  const model = oneDocToImport(doc, fileName);
  if (!model.pages.length) {
    toast("这个 .one 文件里没有找到页面", "err");
    return;
  }
  // 一个 .one 分区文件 = 一本笔记本（按文件名）+ 一个分区（按分区显示名）+ 多个页面
  const nb = createNotebook(model.notebookName, "#2b579a");
  const sec = nb.sections[0];
  if (sec) {
    sec.name = model.sectionName || "OneNote 分区";
    sec.pages = [];
  }
  const targetSec = sec || createSection(nb.id, model.sectionName || "OneNote 分区");
  let firstPage = null;
  let blockCount = 0;
  for (const p of model.pages) {
    const created = createPage(targetSec.id, { title: p.title, blocks: p.blocks });
    if (!firstPage) firstPage = created;
    blockCount += p.blocks.length;
  }
  S.notebookId = nb.id;
  markDirty();
  ui.renderAll();
  if (firstPage) selectPage(firstPage.id);
  B.growSheet();
  const warn = doc.warnings?.length ? `（${doc.warnings[0]}）` : "";
  toast(`已导入「${model.sectionName}」：${model.pages.length} 个页面、${blockCount} 个内容块${model.totalImages ? `、${model.totalImages} 张图片` : ""}${warn}`, "ok");
}

function importOneError(message, fileName) {
  openModal({
    title: "这个 .one 文件没能读出来",
    body: `<div style="font-size:13px;line-height:1.85">
      <p style="margin:0 0 10px">文件：<b>${esc(fileName || ".one")}</b></p>
      <p style="margin:0 0 10px;color:var(--danger)">${esc(message)}</p>
      <p style="margin:0 0 6px"><b>可以这样处理：</b></p>
      <ul style="margin:0;padding-left:20px;color:var(--ink-2)">
        <li>只支持 OneNote 2010 及以后保存的 <code>.one</code> 分区文件；<code>.onetoc2</code> 是目录文件，不用选它</li>
        <li>设置了密码的分区：先在 OneNote 里「文件 → 信息 → 密码」取消密码并保存，再导入</li>
        <li>在线版 / 新版包格式：在 OneNote 桌面版里打开后「另存为」新的 .one</li>
        <li>实在不行：在 OneNote 里导出 PDF，再用其他工具转成 Markdown 后导入</li>
      </ul>
    </div>`,
    foot: `<button class="btn" data-k="ok">知道了</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="ok"]').onclick = () => closeModal();
    },
  });
}

/* ================= Obsidian 仓库 / Notion 导出包 导入 ================= */

async function importVaultFlow(type) {
  let path = null;
  if (type === "obsidian") {
    path = await api.pickFolder({ title: "选择 Obsidian 仓库文件夹（含 .md 笔记）" });
  } else {
    path = await api.pickFile({ filters: [{ name: "Notion 导出 ZIP", extensions: ["zip"] }] });
  }
  if (!path) return;
  const label = String(path).split(/[\\/]/).filter(Boolean).pop() || (type === "obsidian" ? "Obsidian 仓库" : "Notion 导出.zip");
  toast(type === "obsidian" ? "正在读取 Obsidian 仓库…" : "正在读取 Notion 导出包…");
  try {
    const data = type === "obsidian" ? await api.importMarkdownFolder(path) : await api.importNotionZip(path);
    await finishVaultImport(data, label, type);
  } catch (e) {
    importError(String(e?.message || e), label);
  }
}

async function finishVaultImport(data, label, type) {
  const files = data?.files || [];
  if (!files.length) {
    toast(type === "notion" ? "ZIP 里没有找到 .md 笔记（Notion 导出时请选择「Markdown & CSV」）" : "这个文件夹里没有找到 .md / .markdown / .txt 笔记", "err");
    return;
  }
  // 1) 附件入库（图片 → 应用附件库），建立 相对路径/文件名/去扩展名 → 附件名 的查找表
  const byPath = {};
  const byBase = {};
  let assetCount = 0;
  for (const a of data.assets || []) {
    try {
      const meta = await api.importAssetB64(a.name || "image.png", a.b64);
      const rel = String(a.path || a.name || "").toLowerCase();
      const base = String(a.name || "").toLowerCase();
      byPath[rel] = meta.asset;
      byPath[base] = meta.asset;
      byBase[base] = meta.asset;
      byBase[base.replace(/\.[^.]+$/, "")] = meta.asset;
      // Notion 图片名常带 32 位哈希前缀/后缀，额外登记去哈希后的名字
      const clean = base.replace(/\s+[0-9a-f]{32}(?=\.[^.]+$)/, "").replace(/^[0-9a-f]{32}\s+/, "");
      if (clean) byBase[clean] = meta.asset;
      assetCount++;
    } catch (e) {
      console.warn("附件入库失败", a?.name, e);
    }
  }
  const resolveAsset = (raw) => {
    let s = String(raw || "").split("|")[0].split("#")[0].trim();
    try { s = decodeURIComponent(s); } catch {}
    s = s.replace(/^\.?\//, "").replace(/\\/g, "/");
    const low = s.toLowerCase();
    const base = low.split("/").pop() || "";
    return byPath[low] || byPath[base] || byBase[base] || byPath[s.replace(/\s+/g, "%20").toLowerCase()] || "";
  };

  // 2) 新建笔记本：顶层文件夹 → 分区，其余层级在页面标题前保留目录名提示（简化）
  const nbName = String(label || (type === "obsidian" ? "Obsidian 仓库" : "Notion 导出")).replace(/\.zip$/i, "").slice(0, 50);
  const nb = createNotebook(nbName || "导入的笔记", type === "obsidian" ? "#7c5cff" : "#2f3437");
  const rootSec = nb.sections[0];
  rootSec.name = type === "obsidian" ? "根目录笔记" : "导入的页面";
  rootSec.pages = [];
  const secMap = {};
  const pickSection = (rel) => {
    const parts = String(rel || "").split("/");
    if (parts.length <= 1) return rootSec;
    const top = parts[0].trim() || "其他";
    if (!secMap[top]) secMap[top] = createSection(nb.id, top.slice(0, 40)) || rootSec;
    return secMap[top];
  };

  let count = 0;
  let totalBlocks = 0;
  let firstPage = null;
  const MAX_PAGES = 500;
  for (const f of files.slice(0, MAX_PAGES)) {
    try {
      const blocks = vaultMdToBlocks(f.content || "", resolveAsset);
      let title = vaultPageTitle(f.name || "无标题笔记", f.content || "");
      // 嵌套目录的笔记：标题前保留一段目录名，避免同名混淆
      const parts = String(f.path || "").split("/");
      if (type === "obsidian" && parts.length > 2) {
        const sub = parts.slice(1, -1).join(" / ");
        if (sub && !title.includes(sub)) title = `${sub} · ${title}`.slice(0, 120);
      }
      const sec = pickSection(f.path || "");
      const pg = createPage(sec.id, { title: title || "无标题笔记", blocks });
      if (!firstPage) firstPage = pg;
      count++;
      totalBlocks += blocks.length;
    } catch (e) {
      console.warn("笔记转换失败", f?.path, e);
    }
  }
  S.notebookId = nb.id;
  markDirty();
  ui.renderAll();
  if (firstPage) selectPage(firstPage.id);
  B.growSheet();
  const more = files.length > MAX_PAGES ? `（仅导入前 ${MAX_PAGES} 篇）` : "";
  const skip = data.skipped ? `，跳过 ${data.skipped} 个不支持的文件` : "";
  toast(`已导入 ${count} 篇笔记、${totalBlocks} 个内容块、${assetCount} 个附件${more}${skip}`, "ok");
}

async function importOneBuffer(name, bytesLoader) {
  try {
    const doc = await bytesLoader();
    finishOneImport(doc, name || "导入.one");
  } catch (e) {
    importOneError(String(e?.message || e), name);
  }
}

async function importMarkdown() {
  const path = await api.pickFile({ filters: [{ name: "文本", extensions: ["md", "markdown", "txt"] }] });
  if (!path) return;
  try {
    const text = await api.readTextFile(path);
    const name = path.split(/[\\/]/).pop().replace(/\.[^.]+$/, "");
    const blocks = mdToBlocks(text);
    const p = createPage(S.sectionId, { title: name, blocks, top: true });
    ui.renderAll();
    selectPage(p.id);
    B.growSheet();
    toast(`已导入 ${blocks.length} 个内容块`, "ok");
  } catch (e) { toast(String(e), "err"); }
}

async function importTableAsPage() {
  const path = await api.pickFile({ filters: [{ name: "表格文件", extensions: ["xlsx", "xls", "xlsm", "ods", "csv", "tsv"] }] });
  if (!path) return;
  try {
    const data = await api.importTable(path);
    const block = T.tableBlockFromData(data, { mode: "embed" });
    try {
      const meta = await api.importAsset(path);
      block.source = { ...(block.source || {}), asset: meta.asset };
    } catch {}
    const p = createPage(S.sectionId, { title: data.name.replace(/\.[^.]+$/, ""), blocks: [{ id: `b_${Date.now()}`, x: 0, y: 0, ...block }], top: true });
    ui.renderAll();
    selectPage(p.id);
    B.growSheet();
  } catch (e) { toast(String(e), "err"); }
}

function mdToBlocks(md) {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let y = 0;
  let para = [];
  let todo = null;
  const flushPara = () => {
    if (!para.length) return;
    const html = para
      .map((l) => {
        if (/^#{1,6}\s/.test(l)) return `<b style="font-size:1.15em">${esc(l.replace(/^#{1,6}\s/, ""))}</b>`;
        if (/^>\s?/.test(l)) return `<span style="color:var(--ink-2)">${esc(l.replace(/^>\s?/, ""))}</span>`;
        if (/^[-*]\s/.test(l)) return `• ${esc(l.replace(/^[-*]\s/, ""))}`;
        return esc(l);
      })
      .join("<br>");
    const h = Math.max(46, html.length / 22 * 26);
    out.push({ id: `b_${Date.now()}${out.length}`, type: "text", x: 0, y, w: 700, html });
    y += h + 16;
    para = [];
  };
  const flushTodo = () => {
    if (!todo) return;
    out.push({ id: `b_${Date.now()}${out.length}`, type: "todo", x: 0, y, w: 580, items: todo });
    y += todo.length * 30 + 24;
    todo = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flushPara(); flushTodo();
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      out.push({ id: `b_${Date.now()}${out.length}`, type: "code", x: 0, y, w: 620, lang: "代码", code: code.join("\n") });
      y += Math.min(360, 60 + code.length * 20) + 16;
      continue;
    }
    if (/^\|.*\|/.test(line) && /^\|[\s:|-]+\|?$/.test(lines[i + 1] || "")) {
      flushPara(); flushTodo();
      const rows = [];
      const split = (l) => l.replace(/^\||\|$/g, "").split("|").map((s) => s.trim());
      rows.push(split(line));
      i += 2;
      while (i < lines.length && /^\|.*\|/.test(lines[i])) rows.push(split(lines[i++]));
      out.push({
        id: `b_${Date.now()}${out.length}`, type: "table", x: 0, y, w: Math.min(860, 160 + rows[0].length * 110),
        h: Math.min(420, 90 + rows.length * 30), name: "导入的表格", mode: "embed", source: { path: "", ext: "" },
        sheets: [{ name: "Sheet1", rows, cols: rows[0].length }], active: 0, density: "comfortable",
        headerRow: true, showRowNo: false, formulas: {}, truncated: false,
      });
      y += 300;
      i--;
      continue;
    }
    const todoM = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
    if (todoM) {
      flushPara();
      todo ||= [];
      todo.push({ text: todoM[2], done: todoM[1].toLowerCase() === "x" });
      continue;
    }
    if (!line.trim()) { flushPara(); flushTodo(); continue; }
    flushTodo();
    para.push(line);
  }
  flushPara(); flushTodo();
  return out;
}

/* ================= 导出 ================= */

/** 导出 HTML 前把文字块里以 data-asset 引用的内嵌图片解析回 data URL（导出文件可离线独立打开） */
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
async function inlineHtmlAssets(html) {
  let out = String(html || "");
  if (!out.includes("data-asset")) return out;
  const names = new Set();
  for (const m of out.matchAll(/<img[^>]*\sdata-asset="([^"]+)"/g)) names.add(m[1]);
  for (const n of names) {
    try {
      const url = await api.assetData(n);
      if (!url) continue;
      const re = new RegExp(`<img([^>]*\\sdata-asset="${escapeRe(n)}"[^>]*)>`, "g");
      out = out.replace(re, (m, attrs) => `<img${attrs.replace(/\ssrc="[^"]*"/, "")} src="${url}">`);
    } catch {}
  }
  return out;
}


function exportMenu() {
  const page = currentPage();
  const hasTable = (page?.blocks || []).some((b) => b.type === "table");
  openModal({
    title: "导出",
    body: `<div style="display:grid;gap:8px">
      ${[
        ["md", "当前页面 → Markdown", "适合沉淀到知识库、Git 仓库", "text"],
        ["html", "当前页面 → HTML", "带样式的单文件，双击即可看", "page"],
        ["pdf", "当前页面 → PDF", "通过系统打印保存为 PDF", "export"],
        ["book", "整本笔记本 → HTML", "含目录，一次打包全部页面", "notebook"],
        ["vault", "Obsidian 兼容仓库 (.zip)", "当前笔记本 → .md 页面 + attachments/ 附件，可直接用 Obsidian 打开", "folder"],
        ...(hasTable ? [["xlsx", "页面内表格 → Excel", hasTable ? "导出第一个表格块" : "", "table"]] : []),
      ]
        .map(
          ([k, name, desc, ico]) => `<div class="tpl-card" data-k="${k}" style="display:flex;gap:11px;align-items:center;padding:11px">
            <div class="tpl-ico" style="margin:0">${icon(ico)}</div>
            <div><div class="tpl-name">${name}</div><div class="tpl-desc">${desc}</div></div>
          </div>`
        )
        .join("")}
    </div>`,
    foot: `<button class="btn" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      body.querySelectorAll(".tpl-card").forEach((card) => {
        card.onclick = async () => {
          const k = card.dataset.k;
          closeModal();
          const p = currentPage();
          if (!p) return;
          if (k === "md") {
            const path = await api.pickSave({ defaultPath: `${safeName(p.title)}.md`, filters: [{ name: "Markdown", extensions: ["md"] }] });
            if (!path) return;
            await api.writeTextFile(path, pageToMarkdown(p));
            toast("已导出 Markdown", "ok");
            api.revealPath(path);
          } else if (k === "html") {
            const path = await api.pickSave({ defaultPath: `${safeName(p.title)}.html`, filters: [{ name: "HTML", extensions: ["html"] }] });
            if (!path) return;
            await api.writeTextFile(path, await inlineHtmlAssets(pageToHtml(p)));
            toast("已导出 HTML", "ok");
            api.revealPath(path);
          } else if (k === "pdf") {
            exportPdf(p);
          } else if (k === "book") {
            const nb = S.db.notebooks.find((n) => n.id === p.notebookId);
            const secs = nb.sections.map((sec) => ({ name: sec.name, pages: sec.pages.map((id) => S.db.pages[id]).filter(Boolean) }));
            const path = await api.pickSave({ defaultPath: `${safeName(nb.name)}.html`, filters: [{ name: "HTML", extensions: ["html"] }] });
            if (!path) return;
            await api.writeTextFile(path, await inlineHtmlAssets(notebookToHtml(nb, secs)));
            toast("已导出整本笔记本", "ok");
            api.revealPath(path);
          } else if (k === "vault") {
            const nb = S.db.notebooks.find((n) => n.id === (p.notebookId || S.notebookId));
            if (!nb) return;
            const files = [];
            const assets = new Set();
            const walkSections = (secs, prefix) => {
              for (const sec of secs || []) {
                const dir = `${prefix}/${safeName(sec.name || "分区")}`;
                for (const pid of sec.pages || []) {
                  const pg = S.db.pages[pid];
                  if (!pg) continue;
                  let md = pageToMarkdown(pg);
                  const as = collectPageAssets(pg);
                  as.forEach((a) => assets.add(a));
                  md = rewriteVaultAssetLinks(md, as);
                  files.push({ path: `${dir}/${safeName(pg.title || "无标题页面")}.md`, content: md });
                }
                walkSections(sec.children || [], dir);
              }
            };
            walkSections(nb.sections || [], safeName(nb.name || "笔记本"));
            if (!files.length) { toast("这个笔记本里还没有页面", "err"); return; }
            const path = await api.pickSave({ defaultPath: `${safeName(nb.name)}-Obsidian.zip`, filters: [{ name: "ZIP 压缩包", extensions: ["zip"] }] });
            if (!path) return;
            try {
              const n = await api.exportVaultZip(path, files, [...assets]);
              toast(`已导出 Obsidian 仓库：${files.length} 篇 Markdown + ${assets.size} 个附件（共 ${n} 个文件）`, "ok");
              api.revealPath(path);
            } catch (err) { toast(`导出失败：${String(err?.message || err)}`, "err"); }
          } else if (k === "xlsx") {
            const blk = p.blocks.find((b) => b.type === "table");
            if (blk) T.exportTable(blk, "xlsx");
          }
        };
      });
    },
  });
}

const safeName = (s) => (s || "未命名").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);

function exportPdf(p) {
  toast("正在准备打印视图，请在打印窗口选择「另存为 PDF」");
  setTimeout(() => window.print(), 320);
}

/* ================= 快捷键 ================= */

// 应用内块剪贴板：复制 / 剪切一个已有文件块，再粘进图文块。
// 只在「没在编辑文字 + 选中了文件类块」时接管 Ctrl+C/X，避免抢走正常的文字复制。
let blockClipboard = null;

/** 撤销/重做重绘后：如果之前正在某个块里输入，把焦点放回该块文字末尾，方便接着打字 */
function restoreBlockEditing(blockId) {
  try {
    const host = document.querySelector(`.block[data-id="${CSS.escape(blockId)}"]`);
    const ed = host?.querySelector('[contenteditable="true"]');
    if (!ed) return;
    ed.focus({ preventScroll: true });
    const r = document.createRange();
    r.selectNodeContents(ed);
    r.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } catch {}
}

function bindKeys() {
  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const editing = B.isEditing();

    const blockKey = mod && !e.shiftKey && !e.altKey && ["c", "x", "v"].includes(e.key.toLowerCase());
    if (blockKey) {
      // 内部剪贴板里有文件块 + 目标是文字 / 图文块 → 即使焦点在文字区也优先挂入，
      // 这正是「选中文件块 Ctrl+C，点一下图文块 Ctrl+V」的场景。
      if (e.key.toLowerCase() === "v" && blockClipboard) {
        const target = comboElFromSelected() || comboElFromFocus();
        if (target) {
          e.preventDefault();
          const ok = B.addComboItemsFromBlocks(target.dataset.id, [blockClipboard.id], blockClipboard.cut);
          if (ok) blockClipboard = null;
          else toast("请先选中文字块或图文块，再粘贴文件", "err");
          return;
        }
      }
      if (editing) {
        // 正在写字时的 Ctrl+C/V 交给浏览器原生处理（复制 / 粘贴文字）
        blockClipboard = null;
      } else if (e.key.toLowerCase() === "c" || e.key.toLowerCase() === "x") {
        const id = S.selBlock;
        const b = id ? B.findBlock(id) : null;
        if (b && ["image", "file", "doc", "table"].includes(b.type)) {
          e.preventDefault();
          blockClipboard = { id, cut: e.key.toLowerCase() === "x" };
          toast(`已${blockClipboard.cut ? "剪切" : "复制"}「${b.name || b.type}」，选中文字 / 图文块后 Ctrl+V 可挂进去`, "");
          return;
        }
        blockClipboard = null;
      }
    }

    if (e.key === "Escape") {
      if (!$("#modal-overlay").hidden) return closeModal();
      if (!$("#search-overlay").hidden) { closeSearch(); return; }
      S.selBlock = null;
      S.selBlocks = [];
      document.querySelectorAll(".block.is-active").forEach((el) => el.classList.remove("is-active"));
      try { B.updateSelBar?.(); } catch {}
      return;
    }
    if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveNow().then(() => toast("已保存", "ok")).catch(() => {});
      return;
    }
    if (mod && e.key.toLowerCase() === "n") {
      e.preventDefault();
      $("#btn-new-page").click();
      return;
    }
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openSearch();
      return;
    }
    if (mod && e.key.toLowerCase() === "t") {
      e.preventDefault();
      openTablePicker(document.querySelector('[data-act="table"]'));
      return;
    }
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      insertLinkFlow();
      return;
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      addInkBlock();
      return;
    }
    // 全局撤销 / 重做：一律走应用级撤销栈（打字、格式、拖拽、缩放、删除、表格、待办、代码…都在同一栈里）。
    // 之前编辑态把 Ctrl+Z 交给浏览器原生撤销：原生栈与我们的 DOM 格式引擎/重绘不同步，
    // 常常毫无反应、或者只撤掉刚打的字却留下格式改动，表现为「Ctrl+Z 没反应」。
    if (mod && e.key.toLowerCase() === "z") {
      const ae = document.activeElement;
      // 弹层里、或焦点在普通输入框（页标题 / 速记条 / 搜索框…）时保留系统原生文本撤销
      if (!$("#modal-overlay")?.hidden || !$("#search-overlay")?.hidden) return;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
      e.preventDefault();
      const host = ae && ae.isContentEditable && ae.closest ? ae.closest("#blocks .block") : null;
      const backId = host?.dataset.id || null;
      window.__fmtUndoArmed = 0;
      const ok = e.shiftKey ? redo() : undo();
      if (!ok) { toast(e.shiftKey ? "没有可重做的操作" : "没有可撤销的操作"); return; }
      if (backId) setTimeout(() => restoreBlockEditing(backId), 0);
      return;
    }
    if (mod && e.key.toLowerCase() === "y") {
      const ae = document.activeElement;
      if (!$("#modal-overlay")?.hidden || !$("#search-overlay")?.hidden) return;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA")) return;
      e.preventDefault();
      const host = ae && ae.isContentEditable && ae.closest ? ae.closest("#blocks .block") : null;
      const backId = host?.dataset.id || null;
      window.__fmtUndoArmed = 0;
      if (!redo()) { toast("没有可重做的操作"); return; }
      if (backId) setTimeout(() => restoreBlockEditing(backId), 0);
      return;
    }
    if (mod && e.key === "=") { e.preventDefault(); B.applyZoom(S.zoom * 1.12); return; }
    if (mod && e.key === "-") { e.preventDefault(); B.applyZoom(S.zoom / 1.12); return; }
    if ((e.key === "Delete" || e.key === "Backspace") && !editing && (S.selBlock || (S.selBlocks || []).length)) {
      e.preventDefault();
      B.deleteSelected();
    }
  });

  // 块右键菜单
  $("#blocks").addEventListener("contextmenu", (e) => {
    const el = e.target.closest(".block");
    if (!el) return;
    e.preventDefault();
    B.selectBlock(el.dataset.id);
    B.blockMenu(el.dataset.id, e.clientX, e.clientY, e.target);
  });
}

async function insertLinkFlow() {
  const name = await promptModal("插入页面链接", "", "输入目标页面名称");
  if (!name) return;
  const page = currentPage();
  const target = allPages().find((p) => p.title === name);
  const el = document.activeElement?.isContentEditable ? document.activeElement : null;
  if (el) {
    document.execCommand("insertText", false, `[[${name}]]`);
    const blk = page.blocks.find((b) => {
      const node = document.querySelector(`.block[data-id="${b.id}"] [contenteditable]`);
      return node === el;
    });
    if (blk && blk.type === "text") { blk.html = el.innerHTML; markDirty(); }
  } else {
    B.addBlock("text", {}, { focus: false, html: `链接到 <span class="pg-link" data-page="${esc(name)}">${esc(name)}</span>`, w: 420 });
  }
  if (!target) toast(`还没有「${name}」，点击链接可创建`, "");
}

/* ================= 拖放 / 粘贴 ================= */

/** 拖放 / 粘贴命中复合块时，把附件挂进去，而不是在旁边另建一个块 */
// 文字块与复合块都能接收粘贴 / 拖入的文件。普通文字块在挂载时会自动升级成复合块，
// 所以这里统一识别「可写文字的块」——用户正在哪段文字里写，文件就挂到哪段下面。
function textBlockFrom(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return el?.closest?.(".block.b-text-host, .block.b-combo, .block.b-text") || null;
}
function comboElFromPoint(clientX, clientY) {
  try { return textBlockFrom(document.elementFromPoint(clientX, clientY)); }
  catch { return null; }
}
function comboElFromFocus() {
  const fromFocus = textBlockFrom(document.activeElement);
  if (fromFocus) return fromFocus;
  try { return textBlockFrom(getSelection()?.anchorNode); }
  catch { return null; }
}

/** 焦点不在文字区时的兜底：用户刚点过复合块 / 文字块（含提示区、块体），
 *  Ctrl+V 粘贴文件应挂到这个选中的块里，而不是在旁边另建一个文件块。 */
function comboElFromSelected() {
  const id = S.selBlock;
  if (!id) return null;
  const el = document.querySelector(`.block[data-id="${id}"]`);
  if (!el) return null;
  return el.classList.contains("b-text") || el.classList.contains("b-combo") ? el : null;
}

/** 旧版本导入的表格只存了年月日文本、没有隐藏行列信息，看不出 Excel 原貌。
 *  启动时对带 asset 的旧表格块从本地附件静默重解析一次，补齐显示格式；
 *  不联网、不改源文件，只更新笔记里的预览数据。 */
async function migrateOldTables() {
  const targets = [];
  for (const page of Object.values(S.db?.pages || {})) {
    for (const b of page.blocks || []) {
      if (b.type !== "table" || !b.source?.asset) continue;
      // displayFmtVer=4：隐藏行列 + 月日/星期格式保真 + 星期用简称（避免窄列截断）+ Excel 星期口径修正（1=周日）。
      // 用显式版本标记，兼容半修复状态；版本号提升会触发一次性重解析。
      if (b.sheets?.length && b.displayFmtVer !== 4) targets.push(b);
    }
  }
  if (!targets.length) return 0;
  let done = 0;
  for (const b of targets) {
    try {
      let path = "";
      try { path = await api.assetPath(b.source.asset); } catch {}
      if (!path) continue;
      const data = await api.importTable(path);
      if (!data?.sheets?.length) continue;
      b.sheets = data.sheets;
      b.truncated = !!data.truncated;
      b.formulas = {};
      b.displayFmtVer = 4;   // 打标记，避免每次启动都重解析（会冲掉用户的编辑）
      done++;
    } catch (e) {
      console.warn("表格显示格式升级失败：", b.name, e);
    }
  }
  if (done) {
    markDirty();
    B.renderCanvas();
    B.growSheet();
    toast(`已升级 ${done} 个表格的显示格式（隐藏行列、日期/星期）`, "ok");
  }
  return done;
}

function bindDrop() {
  const scroll = $("#canvas-scroll");
  scroll.addEventListener("dragover", (e) => {
    e.preventDefault();
    lastDragPoint = { clientX: e.clientX, clientY: e.clientY };
    scroll.classList.add("drop-hot");
  });
  scroll.addEventListener("dragleave", () => scroll.classList.remove("drop-hot"));
  scroll.addEventListener("drop", async (e) => {
    e.preventDefault();
    scroll.classList.remove("drop-hot");
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    const combo = comboElFromPoint(e.clientX, e.clientY);
    if (combo) { await B.addComboItems(combo.dataset.id, files, false); return; }
    const noteBelow = files.length === 1; // 只拖入一个图片 / 附件时：下方自动留出可写说明的文字块
    let cur = dropPos(e);
    for (const file of files) {
      const at = { ...cur };
      const ext = (file.name.split(".").pop() || "").toLowerCase();
      try {
        if (["xlsx", "xls", "xlsm", "ods", "csv", "tsv"].includes(ext)) {
          const data = await api.importTableBytes(file.name, file);
          const extra = T.tableBlockFromData(data, { mode: "embed" });
          try {
            const meta = await api.importAssetFile(file);
            extra.source = { ...(extra.source || {}), asset: meta.asset };
          } catch {}
          const nb = B.addBlock("table", at, extra);
          if (nb) cur = advanceDropPos(at, nb);
          toast(`已插入表格「${file.name}」`, "ok");
        } else if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) {
          const meta = await api.importAssetFile(file);
          const nb = B.addBlock("image", at, { ...(meta.asset ? { asset: meta.asset } : { dataUrl: meta.data_url }), caption: "", w: 440 });
          if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
        } else if (ext === "one") {
          importOneBuffer(file.name, () => api.importOneBytes(file.name, file));
        } else if (ext === "docx") {
          const meta = await api.importAssetFile(file);
          const assetPath = await api.assetPath(meta.asset);
          const doc = await api.readDocx(assetPath);
          const nb = B.addBlock("doc", at, {
            asset: meta.asset, name: meta.name, size: meta.size,
            html: doc.html, plain: doc.plain, w: 700, h: 460,
            source: { path: "", asset: meta.asset, ext: "docx" },
          });
          if (nb) cur = advanceDropPos(at, nb);
          toast(`已插入 Word 文档「${meta.name}」（只读预览）`, "ok");
        } else {
          const meta = await api.importAssetFile(file);
          const nb = B.addBlock("file", at, { asset: meta.asset, name: meta.name, size: meta.size, displaySize: fmtSize(meta.size) });
          if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
        }
      } catch (err) {
        importError(String(err), file.name);
      }
    }
  });

  // Tauri/WebView2 不会把拖进来的文件放进 DOM 的 dataTransfer，
  // 必须监听 Tauri 自己的 drag-drop 事件，否则表格 / Excel / Word 根本拖不进来。
  const te = window.__TAURI__?.event;
  if (te?.listen) {
    te.listen("tauri://drag-enter", () => scroll.classList.add("drop-hot")).catch(() => {});
    te.listen("tauri://drag-over", (ev) => {
      const p = ev.payload?.position;
      if (p && Number.isFinite(p.x)) lastDragPoint = { clientX: p.x, clientY: p.y };
    }).catch(() => {});
    te.listen("tauri://drag-leave", () => scroll.classList.remove("drop-hot")).catch(() => {});
    te.listen("tauri://drag-drop", async (ev) => {
      scroll.classList.remove("drop-hot");
      const paths = ev.payload?.paths || [];
      if (!paths.length) return;
      const p = ev.payload?.position;
      const pos = lastDragPoint
        ? dropPos(lastDragPoint)
        : p && Number.isFinite(p.x) ? dropPos({ clientX: p.x, clientY: p.y }) : { x: 0, y: 0 };
      const p2 = lastDragPoint || (p && Number.isFinite(p.x) ? { clientX: p.x, clientY: p.y } : null);
      const combo = p2 ? comboElFromPoint(p2.clientX, p2.clientY) : null;
      lastDragPoint = null;
      if (combo) { await B.addComboItems(combo.dataset.id, paths, true); return; }
      await insertDroppedPaths(paths, pos, paths.length === 1);
    }).catch(() => {});
  }
}

let lastDragPoint = null;

/* 从本地路径插入拖进来的文件（Tauri drag-drop 事件给的是路径，不是 File 对象） */
async function insertDroppedPaths(paths, pos, noteBelow = false) {
  let cur = pos;
  for (const path of paths) {
    const at = { ...cur };
    const name = path.split(/[\\/]/).pop() || path;
    const ext = (name.split(".").pop() || "").toLowerCase();
    try {
      if (["xlsx", "xls", "xlsm", "ods", "csv", "tsv"].includes(ext)) {
        const data = await api.importTable(path);
        const extra = T.tableBlockFromData(data, { mode: "embed" });
        try {
          const meta = await api.importAsset(path);
          extra.source = { ...(extra.source || {}), asset: meta.asset };
        } catch {}
        const nb = B.addBlock("table", at, extra);
        if (nb) cur = advanceDropPos(at, nb);
        toast(`已插入表格「${name}」`, "ok");
      } else if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) {
        const meta = await api.importAsset(path);
        const nb = B.addBlock("image", at, { ...(meta.asset ? { asset: meta.asset } : { dataUrl: meta.data_url }), caption: "", w: 440 });
        if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
      } else if (ext === "docx") {
        const meta = await api.importAsset(path);
        const doc = await api.readDocx(await api.assetPath(meta.asset));
        const nb = B.addBlock("doc", at, {
          asset: meta.asset, name: meta.name, size: meta.size,
          html: doc.html, plain: doc.plain, w: 700, h: 460,
          source: { path, asset: meta.asset, ext: "docx" },
        });
        if (nb) cur = advanceDropPos(at, nb);
        toast(`已插入 Word 文档「${meta.name}」（只读预览）`, "ok");
      } else if (ext === "one") {
        await importOneBuffer(name, () => api.importOne(path));
      } else {
        const meta = await api.importAsset(path);
        const nb = B.addBlock("file", at, { asset: meta.asset, name: meta.name, size: meta.size, displaySize: fmtSize(meta.size) });
        if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
      }
    } catch (err) {
      importError(String(err), name);
    }
  }
}

function dropPos(e) {
  const rect = $("#blocks").getBoundingClientRect();
  return {
    x: Math.max(0, (e.clientX - rect.left) / S.zoom),
    y: Math.max(0, (e.clientY - rect.top) / S.zoom),
  };
}

/** 一次拖入多个文件时：后一个接在前一个下面，不再全堆在同一点导致无法拖动 */
function advanceDropPos(at, block) {
  const el = document.querySelector(`.block[data-id="${block.id}"]`);
  const h = el?.offsetHeight || block.h || 120;
  return { x: at.x, y: (block.y || 0) + h + 24 };
}

/** 剪贴板里的文件：表格/图片/Word 走对应预览，其余一律作为附件卡片插入。
 *  以前这里只认图片，PDF/TXT/压缩包等粘贴后会被静默丢掉。 */
async function insertPastedFiles(files, startPos, noteBelow = false) {
  let cur = startPos || B.nextSpot();
  for (const file of files) {
    const at = { ...cur };
    const name = file.name || "未命名文件";
    const ext = (name.split(".").pop() || "").toLowerCase();
    try {
      if (["xlsx", "xls", "xlsm", "ods", "csv", "tsv"].includes(ext)) {
        const data = await api.importTableBytes(name, file);
        const extra = T.tableBlockFromData(data, { mode: "embed" });
        try {
          const meta = await api.importAssetFile(file);
          extra.source = { ...(extra.source || {}), asset: meta.asset };
        } catch {}
        const nb = B.addBlock("table", at, extra);
        if (nb) cur = advanceDropPos(at, nb);
        toast(`已插入表格「${name}」`, "ok");
      } else if (["png", "jpg", "jpeg", "gif", "webp", "bmp"].includes(ext)) {
        const meta = await api.importAssetFile(file);
        const nb = B.addBlock("image", at, { ...(meta.asset ? { asset: meta.asset } : { dataUrl: meta.data_url }), caption: "", w: 440 });
        if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
      } else {
        if (ext === "one") {
          await importOneBuffer(name, () => api.importOneBytes(name, file));
          continue;
        }
        const meta = await api.importAssetFile(file);
        if (ext === "docx") {
          try {
            const doc = await api.readDocx(await api.assetPath(meta.asset));
            const nb = B.addBlock("doc", at, {
              asset: meta.asset, name: meta.name, size: meta.size,
              html: doc.html, plain: doc.plain, w: 700, h: 460,
              source: { path: "", asset: meta.asset, ext: "docx" },
            });
            if (nb) cur = advanceDropPos(at, nb);
            toast(`已插入 Word 文档「${meta.name}」（只读预览）`, "ok");
            continue;
          } catch {}
        }
        const nb = B.addBlock("file", at, {
          asset: meta.asset, name: meta.name, size: meta.size, displaySize: fmtSize(meta.size),
        });
        if (nb) { cur = advanceDropPos(at, nb); if (noteBelow) B.addTextBelow(nb.id, { placeholder: "在下方写点说明…" }); }
        toast(`已插入附件「${meta.name}」`, "ok");
      }
    } catch (err) {
      toast(`插入「${name}」失败：${String(err)}`, "err");
    }
  }
}

function bindPaste() {
  document.addEventListener("paste", async (e) => {
    // 文件粘贴优先于文字编辑态：即使焦点在文本块里，Ctrl+V 一个 PDF 也应插成附件。
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      const combo = comboElFromFocus() || comboElFromSelected();
      if (combo) {
        e.preventDefault();
        await B.addComboItems(combo.dataset.id, files, false);
        return;
      }
      e.preventDefault();
      await insertPastedFiles(files, undefined, files.length === 1);
      return;
    }
    // 浏览器扩展「墨云笔记网页剪藏」：复制的内容开头带 <!--INKNOTE-CLIP:1:…-->，编辑态也接管，直接生成新页面
    const clipHtml = e.clipboardData?.getData("text/html") || "";
    const clip = parseInkClipHtml(clipHtml);
    if (clip) {
      e.preventDefault();
      clipFromClipboard(clip);
      return;
    }
    if (B.isEditing()) return;
    const text = e.clipboardData?.getData("text/plain") || "";
    if (!text) return;
    const looksTable = text.includes("\t") && text.split("\n").length > 1;
    if (!looksTable) return;
    e.preventDefault();
    try {
      const rows = await api.parseTableText(text);
      if (!rows.length) return;
      const cols = Math.max(...rows.map((r) => r.length));
      B.addBlock("table", B.nextSpot(), {
        name: "粘贴的表格", mode: "embed", source: { path: "", ext: "" },
        sheets: [{ name: "Sheet1", rows, cols }], active: 0, density: "comfortable",
        headerRow: true, showRowNo: false, formulas: {}, truncated: false,
        w: Math.min(880, 160 + cols * 106), h: Math.min(440, 100 + rows.length * 28),
      });
      toast("已把粘贴内容识别为表格", "ok");
    } catch (err) {
      toast(String(err), "err");
    }
  });
}

/* 空页面提示：单击也能写字 */
$("#sheet")?.addEventListener("click", (e) => {
  if (e.target.closest(".block")) return;
  if ((currentPage()?.blocks || []).length) return;
  B.addBlock("text", { x: 0, y: 0 }, { focus: true, html: "" });
});

/* Android 系统分享（ACTION_SEND text/plain）：MainActivity 调用，把分享的文字存成新页面 */
window.__inknoteShare = function (text, subject) {
  try {
    const raw = String(text || "").trim();
    if (!raw) return false;
    const lines = raw.split(/\r?\n/).map((l) => l.trim());
    const html = lines.map((l) => (l ? `<div>${esc(l)}</div>` : "<div><br></div>")).join("");
    const subj = String(subject || "").trim();
    const first = (lines.find((l) => l) || "").slice(0, 28);
    const title = (subj || first || "系统分享").slice(0, 60);
    const secId = ui.preferredSectionId?.() || S.sectionId;
    const p = createPage(secId, {
      title,
      blocks: [{ id: `b_${Date.now().toString(36)}sh`, type: "text", x: 0, y: 0, w: 700, html }],
      top: true,
    });
    if (!p) return false;
    markDirty();
    ui.renderAll();
    selectPage(p.id);
    B.growSheet();
    toast(`已从系统分享创建笔记「${title.slice(0, 16)}」`, "ok");
    return true;
  } catch (e) {
    console.warn("share failed", e);
    return false;
  }
};
