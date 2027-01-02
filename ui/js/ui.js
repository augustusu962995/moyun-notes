/* 侧栏、页面列表、右侧面板的渲染与交互 */

import {
  S, allPages, currentPage, currentSection, getPage, getNotebook, notebookOfSection, getSection, sectionPath, sectionPages,
  allSectionsOf, collectSectionPages, removeSectionDeep, trashNotebook, restoreNotebook, moveNotebook, moveSection, moveSectionTo,
  selectPage, selectSection, createPage, createSection, createNotebook,
  deletePage, duplicatePage, markDirty, markLocalDirty, emit, applyTheme, pageSiblings, movePageTo,
} from "./store.js";
import { $, $$, icon, esc, fmtTime, showMenu, promptModal, confirmModal, openModal, closeModal, toast, stripHtml } from "./util.js";
import { renderCanvas } from "./blocks.js";
import * as api from "./api.js";
import { notebookToHtml } from "./exporters.js";

/* ================= 左侧：笔记本 / 分区 ================= */

const HIDDEN_KEY = "inknote.hiddenNotebooks";

export function hiddenSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem(HIDDEN_KEY) || "[]"));
  } catch {
    return new Set();
  }
}

export function setHiddenSet(set) {
  localStorage.setItem(HIDDEN_KEY, JSON.stringify([...set]));
}

export function hideNotebook(nbId) {
  const s = hiddenSet();
  s.add(nbId);
  setHiddenSet(s);
  renderAll();
  toast("已隐藏该笔记本（菜单 → 显示/隐藏笔记本 里可恢复）", "ok");
}

export function showNotebook(nbId) {
  const s = hiddenSet();
  s.delete(nbId);
  setHiddenSet(s);
  renderAll();
  toast("已恢复显示该笔记本", "ok");
}

/** 设置：显示哪些笔记本（本机生效，不影响同步数据） */
export function openNotebookVisibility() {
  const hidden = hiddenSet();
  openModal({
    title: "显示的笔记本",
    wide: true,
    body: `
      <p class="sync-tip">勾选要在本机显示的笔记本。隐藏只影响这台设备的显示，数据仍在、照常同步；换设备可以单独设置（比如公司只看工作笔记本）。</p>
      <div class="vis-list">
        ${S.db.notebooks
          .map(
            (nb) => `<label class="vis-row">
              <input type="checkbox" data-nb="${nb.id}" ${hidden.has(nb.id) ? "" : "checked"} />
              <span class="nb-icon" style="color:${nb.color}">${icon("notes-book")}</span>
              <span class="vis-name">${esc(nb.name)}</span>
              <span class="vis-count">${allSectionsOf(nb).reduce((n, x) => n + x.pages.length, 0)} 页</span>
            </label>`
          )
          .join("")}
      </div>
      <div class="sync-row" style="margin-top:10px">
        <button class="btn" data-k="all">全部显示</button>
      </div>`,
    foot: `<button class="btn primary" data-k="ok">保存</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="ok"]').onclick = () => {
        const set = hiddenSet();
        body.querySelectorAll("input[data-nb]").forEach((cb) => {
          if (cb.checked) set.delete(cb.dataset.nb);
          else set.add(cb.dataset.nb);
        });
        setHiddenSet(set);
        closeModal();
        renderAll();
        toast("已更新显示设置", "ok");
      };
      body.querySelector('[data-k="all"]').onclick = () => {
        body.querySelectorAll("input[data-nb]").forEach((cb) => (cb.checked = true));
      };
    },
  });
}

/** 菜单栏：新建笔记本 */
export async function addNotebookFlow() {
  const name = await promptModal("新建笔记本", "新笔记本");
  if (!name) return;
  const nb = createNotebook(name, pickColor());
  S.notebookId = nb.id;
  renderAll();
  toast(`已创建笔记本「${name}」`, "ok");
}

/* ================= 启动页 / 新页面归属 ================= */

/** 新建页面落在哪个分区：
 *  1. 正在某个分区里（S.sectionId 有效）→ 永远落在当前分区——用户在哪个笔记本/分区里点新建，就建在哪里，绝不跳去别的笔记本；
 *  2. 当前没有任何分区上下文（首次启动 / 尚未选中分区）→ 才用设置里的默认归属；
 *  3. 都没设 → 第一个笔记本的第一个分区。
 *  v1.3.59 之前第 1 步排在第 2 步之后，导致设置了默认分区后，在别的笔记本里点「+」也会被拽到收件箱。 */
export function preferredSectionId() {
  if (S.sectionId && getSection(S.sectionId)) return S.sectionId;
  const def = S.db.prefs?.defaultSectionId;
  if (def && getSection(def)) return def;
  return S.db.notebooks[0]?.sections[0]?.id || null;
}

/** 收集所有分区（含子分区），按笔记本分组，供下拉选择 */
function collectSections() {
  const out = [];
  for (const nb of S.db.notebooks || []) {
    const walk = (list, trail) => {
      for (const sec of list || []) {
        if (sec.id) out.push({ id: sec.id, name: trail.length ? `${trail.join(" / ")} / ${sec.name}` : `${nb.name} / ${sec.name}` });
        if (sec.children?.length) walk(sec.children, [...trail, sec.name]);
      }
    };
    walk(nb.sections, []);
  }
  return out;
}

/** 收集所有页面（含子页面），按「笔记本 / 分区 / 页面」分组，供启动页下拉选择 */
function collectPageOptions() {
  const out = [];
  const walkPages = (ids, nbName, secName, depth) => {
    for (const id of ids || []) {
      const p = getPage(id);
      if (!p) continue;
      out.push({ id, label: `${nbName} / ${secName} / ${"　".repeat(depth)}${p.title || "无标题页面"}` });
      if (p.children?.length) walkPages(p.children, nbName, secName, depth + 1);
    }
  };
  const walkSecs = (list, nb, trail) => {
    for (const sec of list || []) {
      const sn = trail.length ? `${trail.join(" / ")} / ${sec.name}` : sec.name;
      walkPages(sec.pages, nb.name, sn, 0);
      if (sec.children?.length) walkSecs(sec.children, nb, [...trail, sec.name]);
    }
  };
  for (const nb of S.db.notebooks || []) walkSecs(nb.sections, nb, []);
  return out;
}

export function openLaunchModal() {
  const prefs = S.db.prefs || (S.db.prefs = {});
  const launch = prefs.mobileLaunch || "home";
  const defSec = prefs.defaultSectionId || "";
  const target = prefs.launchTarget || { mode: "last", pageId: "", sectionId: "" };
  const tMode = ["last", "page", "section"].includes(target.mode) ? target.mode : "last";
  const secOpts = ['<option value="">跟随当前分区（不指定）</option>']
    .concat(collectSections().map((s) => `<option value="${esc(s.id)}" ${defSec === s.id ? "selected" : ""}>${esc(s.name)}</option>`))
    .join("");
  const pageOpts = collectPageOptions()
    .map((o) => `<option value="${esc(o.id)}" ${target.pageId === o.id ? "selected" : ""}>${esc(o.label)}</option>`)
    .join("");
  const targetSecOpts = collectSections()
    .map((s) => `<option value="${esc(s.id)}" ${target.sectionId === s.id ? "selected" : ""}>${esc(s.name)}</option>`)
    .join("");
  // 目标页/分区被删掉时给个提示，避免选了已不存在的页面却以为生效
  const staleNote = (tMode === "page" && target.pageId && !getPage(target.pageId)) || (tMode === "section" && target.sectionId && !collectSections().some((s) => s.id === target.sectionId))
    ? `<p class="sync-tip" style="color:var(--danger)">之前指定的启动页已不存在（可能已删除），请重新选择。</p>` : "";
  openModal({
    title: "启动页与默认位置",
    body: `<div class="fmt-defaults">
      <p class="sync-tip">只影响之后的启动与新建，已有内容不会被改动。</p>
      <label>启动时打开
        <select id="lg-target" class="btn">
          <option value="last" ${tMode === "last" ? "selected" : ""}>上次停留的页面（默认）</option>
          <option value="page" ${tMode === "page" ? "selected" : ""}>指定页面</option>
          <option value="section" ${tMode === "section" ? "selected" : ""}>指定分区的第一页</option>
        </select>
      </label>
      ${staleNote}
      <label id="lg-page-row" ${tMode === "page" ? "" : "hidden"}>选择页面
        <select id="lg-page" class="btn">${pageOpts}</select>
      </label>
      <label id="lg-sec2-row" ${tMode === "section" ? "" : "hidden"}>选择分区
        <select id="lg-sec2" class="btn">${targetSecOpts}</select>
      </label>
      <p class="sync-tip">指定启动页后，每次打开软件都会直接进入这一页，不再跳回上次看过的其他笔记本；目标页面被删除时自动回到上次停留的页面。</p>
      <label>手机打开时先显示
        <select id="lg-launch" class="btn">
          <option value="home" ${launch === "home" ? "selected" : ""}>首页（推荐）</option>
          <option value="notebooks" ${launch === "notebooks" ? "selected" : ""}>笔记本列表</option>
        </select>
      </label>
      <p class="sync-tip">选「首页」时，手机打开应用先显示首页，点「进入笔记本」后再进入上面的启动页。</p>
      <label>无当前分区时的默认归属
        <select id="lg-sec" class="btn">${secOpts}</select>
      </label>
      <p class="sync-tip">新建页面永远落在你正在看的分区（在「工作」里点 + 就建在「工作」，不会跳到别的笔记本）。这里只决定还没有进入任何分区时（例如首次启动）新建页面放到哪里；选「跟随当前分区」则不指定。</p>
    </div>`,
    foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">保存</button>`,
    onMount: (body, foot) => {
      const launchSel = body.querySelector("#lg-launch"), secSel = body.querySelector("#lg-sec");
      const targetSel = body.querySelector("#lg-target"), pageSel = body.querySelector("#lg-page"), tsecSel = body.querySelector("#lg-sec2");
      const syncRows = () => {
        const m = targetSel.value;
        body.querySelector("#lg-page-row").hidden = m !== "page";
        body.querySelector("#lg-sec2-row").hidden = m !== "section";
      };
      targetSel.onchange = syncRows;
      foot.querySelector('[data-k="cancel"]').onclick = closeModal;
      foot.querySelector('[data-k="ok"]').onclick = () => {
        const mode = targetSel.value;
        if (mode === "page" && !pageSel.value) { toast("请选择要作为启动页的页面", "err"); return; }
        if (mode === "section" && !tsecSel.value) { toast("请选择要作为启动位置的分区", "err"); return; }
        prefs.mobileLaunch = launchSel.value;
        prefs.defaultSectionId = secSel.value;
        prefs.launchTarget = { mode, pageId: mode === "page" ? pageSel.value : "", sectionId: mode === "section" ? tsecSel.value : "" };
        markDirty();
        closeModal();
        toast("已保存：下次启动会直接打开指定的启动页", "ok");
      };
    },
  });
}

/** 菜单栏：在当前分区新建页面 */
export function createPageFlow() {
  const sec = preferredSectionId();
  if (!sec) return;
  const p = createPage(sec, { title: "无标题页面", top: true });
  renderAll();
  return p;
}

export function renderSidebar() {
  const box = $("#notebook-list");
  const pageCount = (ids) => (ids || []).reduce((n, id) => {
    const p = S.db.pages[id];
    return n + 1 + (p ? pageCount(p.children || []) : 0);
  }, 0);
  const sectionsHtml = (list, nb, depth) =>
    (list || [])
      .map((sec) => {
        const on = sec.id === S.sectionId ? "is-on" : "";
        const kids = sec.children?.length || 0;
        const collapsed = sec.collapsed && kids ? "collapsed" : "";
        const count = pageCount(sec.pages);
        return `<div class="sec ${on} ${collapsed}" data-sec="${sec.id}" data-depth="${depth}" draggable="true" title="拖动可移动位置或层级" style="--c:${sec.color || nb.color};padding-left:${10 + depth * 14}px">
            <span class="sec-caret" data-caret="${sec.id}">${kids ? icon("chevron") : ""}</span>
            <span class="sec-bar" style="background:${sec.color || nb.color}"></span>
            <span class="sec-name">${esc(sec.name)}</span>
            <span class="sec-count">${count || ""}</span>
            <button class="icon-btn sec-add" data-addpage="${sec.id}" title="新建页面">${icon("plus")}</button>
          </div>
          ${kids && !sec.collapsed ? sectionsHtml(sec.children, nb, depth + 1) : ""}`;
      })
      .join("");

  const hidden = hiddenSet();
  const visible = S.db.notebooks.filter((nb) => !hidden.has(nb.id));
  box.innerHTML = visible
    .map((nb) => {
      const collapsed = nb.collapsed ? "collapsed" : "";
      const secs = nb.collapsed
        ? ""
        : sectionsHtml(nb.sections, nb, 0) || `<div class="nb-empty">还没有分区</div>`;
      return `<div class="nb ${collapsed}" data-nb="${nb.id}">
        <div class="nb-head" draggable="true">
          <span class="nb-icon" style="color:${nb.color}">${icon("notes-book")}</span>
          <span class="nb-name">${esc(nb.name)}</span>
          <span class="nb-actions">
            <button class="icon-btn" data-addsec="${nb.id}" title="新建分区">${icon("plus")}</button>
            <button class="icon-btn" data-nbmenu="${nb.id}" title="更多">${icon("more")}</button>
          </span>
          <span class="nb-caret">${icon("chevron")}</span>
        </div>
        <div class="secs">${secs}
          ${nb.collapsed ? "" : `<button class="sec-new" data-addsec="${nb.id}">${icon("plus")}<span>新建分区</span></button>`}
        </div>
      </div>`;
    })
    .join("");

  const wsPath = S.ws?.dir || "";
  $("#ws-label").textContent = wsPath ? shortenPath(wsPath) : "本地工作区";
  $("#ws-label").title = wsPath;
  $("#btn-theme").innerHTML = icon(S.db.prefs.theme === "dark" ? "sun" : "moon");
}

function shortenPath(p) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}

export function bindSidebar() {
  const box = $("#notebook-list");
  box.addEventListener("click", (e) => {
    const delSec = e.target.closest("[data-delsec]");
    if (delSec) {
      e.stopPropagation();
      deleteSectionFlow(delSec.dataset.delsec);
      return;
    }
    const addPage = e.target.closest("[data-addpage]");
    if (addPage) {
      e.stopPropagation();
      const p = createPage(addPage.dataset.addpage, { title: "无标题页面" });
      return;
    }
    const addSec = e.target.closest("[data-addsec]");
    if (addSec) {
      e.stopPropagation();
      addSectionFlow(addSec.dataset.addsec);
      return;
    }
    const menuBtn = e.target.closest("[data-nbmenu]");
    if (menuBtn) {
      e.stopPropagation();
      notebookMenu(menuBtn.dataset.nbmenu, e.clientX, e.clientY);
      return;
    }
    const caret = e.target.closest("[data-caret]");
    if (caret && caret.innerHTML.trim()) {
      e.stopPropagation();
      const sec = getSection(caret.dataset.caret);
      if (sec) {
        sec.collapsed = !sec.collapsed;
        markLocalDirty();
        renderSidebar();
      }
      return;
    }
    const sec = e.target.closest(".sec");
    if (sec) {
      selectSection(sec.dataset.sec);
      return;
    }
    const head = e.target.closest(".nb-head");
    if (head) {
      const nb = getNotebook(head.closest(".nb").dataset.nb);
      nb.collapsed = !nb.collapsed;
      renderSidebar();
      markLocalDirty();
    }
  });

  // 分区可直接拖动：落到目标上 30%/70% 处做同级前/后插入，中间变成其子级
  let dragSec = null;
  const clearDropMarks = () => box.querySelectorAll(".sec.drop-before, .sec.drop-after, .sec.drop-in").forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-in"));
  box.addEventListener("dragstart", (e) => {
    const sec = e.target.closest(".sec");
    if (!sec) return;
    dragSec = sec.dataset.sec;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragSec);
    sec.classList.add("is-dragging");
  });
  // ---- 笔记本拖动排序 ----
  let dragNb = null;
  box.addEventListener("dragstart", (e) => {
    const head = e.target.closest(".nb-head");
    if (!head) return;
    dragNb = head.closest(".nb").dataset.nb;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragNb);
    head.closest(".nb").classList.add("is-dragging-nb");
  });
  box.addEventListener("dragend", () => {
    box.querySelectorAll(".is-dragging-nb").forEach((el) => el.classList.remove("is-dragging-nb"));
    box.querySelectorAll(".nb.drop-before, .nb.drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after"));
    dragNb = null;
  });
  box.addEventListener("dragover", (e) => {
    if (!dragNb) { /* 分区拖动走下面的逻辑 */ }
    const nbEl = e.target.closest(".nb");
    if (dragNb && nbEl && nbEl.dataset.nb !== dragNb) {
      e.preventDefault();
      const r = nbEl.getBoundingClientRect();
      const before = e.clientY - r.top < r.height / 2;
      box.querySelectorAll(".nb").forEach((n) => n.classList.remove("drop-before", "drop-after"));
      nbEl.classList.add(before ? "drop-before" : "drop-after");
      return;
    }
    const sec = e.target.closest(".sec");
    if (!sec || !dragSec) return;
    e.preventDefault();
    clearDropMarks();
    if (sec.dataset.sec === dragSec) return;
    const r = sec.getBoundingClientRect();
    const rel = (e.clientY - r.top) / Math.max(1, r.height);
    sec.classList.add(rel < 0.3 ? "drop-before" : rel > 0.7 ? "drop-after" : "drop-in");
  });
  box.addEventListener("drop", (e) => {
    // 笔记本落点
    if (dragNb) {
      const nbEl = e.target.closest(".nb");
      if (nbEl && nbEl.dataset.nb !== dragNb) {
        e.preventDefault();
        const r = nbEl.getBoundingClientRect();
        const before = e.clientY - r.top < r.height / 2;
        const ids = S.db.notebooks.map((n) => n.id);
        const targetIdx = ids.indexOf(nbEl.dataset.nb);
        moveNotebook(dragNb, before ? targetIdx : targetIdx + 1);
        dragNb = null;
        box.querySelectorAll(".nb").forEach((n) => n.classList.remove("drop-before", "drop-after"));
        renderSidebar();
      }
      return;
    }
    const sec = e.target.closest(".sec");
    if (!sec || !dragSec) return;
    e.preventDefault();
    const r = sec.getBoundingClientRect();
    const rel = (e.clientY - r.top) / Math.max(1, r.height);
    const mode = rel < 0.3 ? "before" : rel > 0.7 ? "after" : "child";
    const okMove = moveSectionTo(dragSec, sec.dataset.sec, mode);
    if (!okMove) toast("这个位置不能放（不能拖进自己的下级）", "err");
    dragSec = null;
    clearDropMarks();
    renderSidebar();
  });
  box.addEventListener("dragend", () => {
    dragSec = null;
    box.querySelectorAll(".sec.is-dragging").forEach((el) => el.classList.remove("is-dragging"));
    clearDropMarks();
  });

  box.addEventListener("contextmenu", (e) => {
    const sec = e.target.closest(".sec");
    if (sec) {
      e.preventDefault();
      sectionMenu(sec.dataset.sec, e.clientX, e.clientY);
      return;
    }
    const nbEl = e.target.closest(".nb");
    if (nbEl) {
      e.preventDefault();
      notebookMenu(nbEl.dataset.nb, e.clientX, e.clientY);
    }
  });

  $("#btn-new-notebook").onclick = async () => {
    const name = await promptModal("新建笔记本", "我的笔记本");
    if (!name) return;
    const nb = createNotebook(name, pickColor());
    renderSidebar();
    const sec = nb.sections[0];
    const p = createPage(sec.id, { title: "无标题页面" });
    renderAll();
  };
}

const COLORS = ["#1f7a6f", "#a8603c", "#5b6ea8", "#8a5a9a", "#b08a2e", "#4a7a52"];
const pickColor = () => COLORS[Math.floor(Math.random() * COLORS.length)];

async function addSubSectionFlow(secId) {
  const name = await promptModal("新建子分区", "子分区");
  if (!name) return;
  createSection(secId, name);
  const parent = getSection(secId);
  if (parent) parent.collapsed = false;
  renderAll();
}

/* 删除分区（右侧栏垃圾桶按钮和右键菜单共用） */
async function deleteSectionFlow(secId) {
  const sec = getSection(secId);
  if (!sec) return;
  const pids = collectSectionPages(sec);
  const ok = await confirmModal("删除分区", `确定删除分区「${esc(sec.name)}」？其中 ${pids.length} 个页面会进入最近删除。`, "删除", true);
  if (!ok) return;
  for (const pid of pids) {
    const p = getPage(pid);
    if (p) { p.deletedAt = Date.now(); S.db.trashed.unshift({ page: p, at: Date.now() }); delete S.db.pages[pid]; }
  }
  removeSectionDeep(secId);
  markDirty();
  emit("structure");
  renderAll();
}

export async function addSectionFlow(nbId) {
  const name = await promptModal("新建分区", "新分区");
  if (!name) return;
  createSection(nbId, name);
  renderAll();
}

function notebookMenu(nbId, x, y) {
  markRowFocus(document.querySelector(`.nb[data-nb="${nbId}"] .nb-head`));
  const nb = getNotebook(nbId);
  showMenu(x, y, [
    { label: "新建分区", icon: "plus", run: () => addSectionFlow(nbId) },
    {
      label: nb.collapsed ? "展开分区" : "收起分区",
      icon: "chevron",
      run: () => { nb.collapsed = !nb.collapsed; markLocalDirty(); renderSidebar(); },
    },
    {
      label: "重命名",
      icon: "page",
      run: async () => {
        const v = await promptModal("重命名笔记本", nb.name);
        if (v) { nb.name = v; renderSidebar(); markDirty(); }
      },
    },
    {
      label: "更换颜色",
      icon: "dot",
      run: () => {
        nb.color = COLORS[(COLORS.indexOf(nb.color) + 1) % COLORS.length];
        renderSidebar();
        markDirty();
      },
    },
    "-",
    {
      label: "上移",
      icon: "chevron",
      run: () => { moveNotebook(nbId, S.db.notebooks.findIndex((n) => n.id === nbId) - 1); renderAll(); },
    },
    {
      label: "下移",
      icon: "chevron",
      run: () => { moveNotebook(nbId, S.db.notebooks.findIndex((n) => n.id === nbId) + 1); renderAll(); },
    },
    {
      label: "隐藏此笔记本",
      icon: "eyeoff",
      run: () => { hideNotebook(nbId); },
    },
    {
      label: "删除笔记本",
      icon: "trash",
      danger: true,
      run: async () => {
        const ok = await confirmModal("删除笔记本", `确定删除「${esc(nb.name)}」？整本会进入「最近删除」，可原样恢复。`, "删除", true);
        if (!ok) return;
        trashNotebook(nbId);
        markDirty();
        emit("structure");
        const first = S.db.notebooks[0];
        if (first?.sections[0]?.pages[0]) selectPage(first.sections[0].pages[0]);
        else createPage(first?.sections[0]?.id || createSection(createNotebook("我的笔记本").id).id, { title: "无标题页面" });
        renderAll();
      },
    },
  ]);
}

/* 分区导出：把分区里所有页面打成一个带目录的 HTML */
async function exportSectionHtml(sec) {
  const pages = collectSectionPages(sec).map((id) => S.db.pages[id]).filter(Boolean);
  if (!pages.length) { toast("这个分区还没有页面", "err"); return; }
  const path = await api.pickSave({ defaultPath: `${safeFileName(sec.name)}.html`, filters: [{ name: "HTML", extensions: ["html"] }] });
  if (!path) return;
  const nb = notebookOfSection(sec.id) || { name: sec.name, color: sec.color || "" };
  await api.writeTextFile(path, notebookToHtml(nb, [{ name: sec.name, pages }]));
  toast("已导出分区 HTML", "ok");
  api.revealPath(path);
}

const safeFileName = (s) => (s || "未命名").replace(/[\\/:*?"<>|]/g, "_").slice(0, 60);

/* OneNote 式分区颜色 */
const SECTION_COLORS = [
  ["#0078d4", "蓝色"], ["#ffb900", "黄色"], ["#107c10", "绿色"], ["#d13438", "红色"],
  ["#8661c5", "紫色"], ["#038387", "蓝绿色"], ["#ca5010", "橙色"], ["#e3008c", "洋红色"],
  ["#0063b1", "蓝色海"], ["#744da9", "紫色海"], ["#8e562e", "茶色"], ["#5d9034", "青柠"],
  ["#018574", "苹果绿"], ["#00b7c3", "青色"], ["#68768a", "银色"],
];

function sectionColorMenu(secId, x, y) {
  const sec = getSection(secId);
  if (!sec) return;
  showMenu(x, y, [
    ...SECTION_COLORS.map(([c, name]) => ({
      label: name,
      run: () => { sec.color = c; markDirty(); renderSidebar(); },
    })),
    "-",
    { label: "无（跟随笔记本）", run: () => { sec.color = ""; markDirty(); renderSidebar(); } },
  ]);
}

/** 菜单打开期间保持来源行高亮，避免"点了三个点就不知道在操作谁" */
function markRowFocus(el) {
  document.querySelectorAll(".is-menu-open").forEach((x) => x.classList.remove("is-menu-open"));
  if (!el) return;
  el.classList.add("is-menu-open");
  const clear = () => {
    el.classList.remove("is-menu-open");
    document.removeEventListener("ink-menu-close", clear);
  };
  document.addEventListener("ink-menu-close", clear, { once: true });
}

function sectionMenu(secId, x, y) {
  const sec = getSection(secId);
  if (!sec) return;
  markRowFocus(document.querySelector(`.sec[data-sec="${secId}"]`));
  const depth = sectionPath(secId).length;
  showMenu(x, y, [
    { label: "新建页面", icon: "plus", run: () => { createPage(secId, { title: "无标题页面", top: true }); renderAll(); } },
    ...(depth < 3 ? [{ label: "新建下级笔记本", icon: "notebook", run: () => addSubSectionFlow(secId) }] : []),
    {
      label: "重命名分区",
      icon: "section",
      run: async () => {
        const v = await promptModal("重命名分区", sec.name);
        if (v) { sec.name = v; renderAll(); markDirty(); }
      },
    },
    "-",
    { label: "导出分区…", icon: "export", run: () => exportSectionHtml(sec) },
    { label: "上移", icon: "chevron", run: () => moveSection(secId, -1) },
    { label: "下移", icon: "chevron", run: () => moveSection(secId, 1) },
    { label: "分区颜色", icon: "tag", run: () => sectionColorMenu(secId, x, y) },
    "-",
    {
      label: "删除分区",
      icon: "trash",
      danger: true,
      run: () => deleteSectionFlow(secId),
    },
  ]);
}

/* ================= 页面列表 ================= */

let plFilter = "";

/** 把子页面提升为所在分区的顶层页面（解除父级关系） */
function liftPageToTop(pageId) {
  const target = S.db.pages[pageId];
  if (!target) return;
  const parent = target.parentId ? S.db.pages[target.parentId] : null;
  if (parent) {
    parent.children = (parent.children || []).filter((id) => id !== pageId);
  }
  // 找到所属分区：沿 parentId 上溯，或直接用页面记录的 sectionId
  const sec = getSection(target.sectionId) || currentSection();
  if (!sec) return;
  if (!sec.pages.includes(pageId)) {
    const idx = parent ? sec.pages.indexOf(parent.id) : -1;
    if (idx >= 0) sec.pages.splice(idx + 1, 0, pageId);
    else sec.pages.push(pageId);
  }
  target.parentId = null;
  markDirty();
  renderPageList();
  toast("已提升为同级页面", "ok");
}

/** 手动触发：按正文重新起标题 */
export function forceAutoTitle(pageId) {
  const page = getPage(pageId);
  if (!page) return;
  page.title = "无标题页面";
  page.titleAuto = false;
  window.__autoTitle?.();
  renderPageList();
  toast("已根据正文生成标题", "ok");
}

export function renderPageList() {
  const sec = currentSection();
  const trail = S.sectionId ? sectionPath(S.sectionId).map((x) => x.name) : [];
  $("#pl-section-name").textContent = trail.length ? trail[trail.length - 1] : "未选择分区";
  $("#pl-section-name").title = trail.join(" / ");
  // 页面支持多级：sec.pages 只放顶层，子页面在 p.children 里
  const kidsOf = (p) => (p?.children || []).filter((id) => S.db.pages[id]);
  const countAll = (ids) => (ids || []).reduce((n, id) => n + 1 + countAll(kidsOf(S.db.pages[id])), 0);
  const total = sec ? countAll(sec.pages) : 0;
  $("#pl-count").textContent = total ? `${total} 个页面` : "";

  const kw = plFilter.trim().toLowerCase();
  const matches = (id) => {
    const p = S.db.pages[id];
    if (!p) return false;
    if (!kw) return true;
    return (p.title || "").toLowerCase().includes(kw) || kidsOf(p).some(matches);
  };

  const rows = [];
  const walkDepth = (ids, depth) => {
    for (const id of ids || []) {
      const p = S.db.pages[id];
      if (!p || !matches(id)) continue;
      const kids = kidsOf(p);
      const tags = (p.tags || []).slice(0, 2).map((t) => `<span class="pg-tag">#${esc(t)}</span>`).join("");
      // 备忘录式摘要：取前两个文本/图文块的纯文本，手机端卡片里显示一行预览
      const summary = (p.blocks || [])
        .filter((b) => b.type === "text" || b.type === "combo")
        .map((b) => stripHtml(b.html || ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const when = p.updated ? fmtTime(p.updated) : "";
      rows.push(`<div class="pg ${p.id === S.pageId ? "is-on" : ""}" data-pg="${p.id}" data-depth="${depth}" title="按住拖动可调整顺序 / 层级" style="--depth:${depth}">
        <div class="pg-title">
          ${kids.length ? `<button class="pg-caret ${p.collapsed ? "is-collapsed" : ""}" data-pgcaret="${p.id}" title="展开/收起">${icon("chevron")}</button>` : `<span class="pg-caret is-empty"></span>`}
          <span class="pg-name">${esc(p.title || "无标题页面")}</span>
          ${when ? `<span class="pg-time">${esc(when)}</span>` : ""}
        </div>
        ${summary ? `<div class="pg-summary">${esc(summary)}</div>` : ""}
        ${tags ? `<div class="pg-meta">${tags}</div>` : ""}
      </div>`);
      if (!p.collapsed) walkDepth(kids, depth + 1);
    }
  };
  walkDepth(sec?.pages || [], 0);

  if (!rows.length) {
    $("#page-list").innerHTML = `<div class="pl-empty">这个分区还没有页面<br>点击右上角 + 新建</div>`;
    return;
  }
  $("#page-list").innerHTML = rows.join("");

  // 当前页滚入视野
  const cur = $(`.pg[data-pg="${S.pageId}"]`);
  cur?.scrollIntoView({ block: "nearest" });
}

/* 手动调整页面顺序（只在同级里上下移动） */
function movePage(id, dir) {
  const list = pageSiblings(id);
  const i = list.indexOf(id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  list.splice(i, 1);
  list.splice(j, 0, id);
  markDirty();
  renderPageList();
}

async function copyPageLink(p) {
  const text = `[[${p.title || "无标题页面"}]]`;
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制指向页面的链接", "ok");
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("已复制指向页面的链接", "ok"); } catch { toast("复制失败", "err"); }
    ta.remove();
  }
}

/* OneNote 式降级/升级：降级 = 挂到上一个兄弟下面；升级 = 提到父级后面 */
function demotePage(id) {
  const list = pageSiblings(id);
  const i = list.indexOf(id);
  if (i <= 0) { toast("上面没有可以挂靠的页面", "err"); return; }
  if (movePageTo(id, list[i - 1], "child")) { renderAll(); toast("已降级为下级笔记本", "ok"); }
}

function promotePage(id) {
  const p = getPage(id);
  if (!p || !p.parentId) { toast("已经是顶层页面", "err"); return; }
  if (movePageTo(id, p.parentId, "after")) { renderAll(); toast("已升级为同级页面", "ok"); }
}

export function bindPageList() {
  const list = $("#page-list");
  list.addEventListener("click", (e) => {
    if (Date.now() < clickSuppressUntil) return;
    const caret = e.target.closest("[data-pgcaret]");
    if (caret) {
      e.stopPropagation();
      const p = getPage(caret.dataset.pgcaret);
      if (p) { p.collapsed = !p.collapsed; markDirty(); renderPageList(); }
      return;
    }
    const item = e.target.closest(".pg");
    if (item) selectPage(item.dataset.pg);
  });

  /* 页面拖动用 pointer 实现（比 HTML5 拖拽更稳）：按住 >7px 开始，松手按落点位置决定 前插/后插/变成下级 */
  let drag = null;
  let clickSuppressUntil = 0;
  const clearMarks = () => list.querySelectorAll(".pg.is-dragging, .pg.drop-before, .pg.drop-after, .pg.drop-in").forEach((el) => el.classList.remove("is-dragging", "drop-before", "drop-after", "drop-in"));
  list.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (e.target.closest("[data-pgcaret]")) return;
    const item = e.target.closest(".pg");
    if (!item) return;
    drag = { id: item.dataset.pg, item, x: e.clientX, y: e.clientY, started: false, target: null, mode: null };
  });
  list.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (!drag.started) {
      if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < 7) return;
      drag.started = true;
      drag.item.classList.add("is-dragging");
    }
    clearMarks();
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest(".pg");
    if (!el || el.dataset.pg === drag.id) { drag.target = null; return; }
    const r = el.getBoundingClientRect();
    const rel = (e.clientY - r.top) / Math.max(1, r.height);
    el.classList.add(rel < 0.3 ? "drop-before" : rel > 0.7 ? "drop-after" : "drop-in");
    drag.target = el.dataset.pg;
    drag.mode = rel < 0.3 ? "before" : rel > 0.7 ? "after" : "child";
  });
  const endDrag = (e, cancelled) => {
    if (!drag) return;
    const { id, started, target, mode } = drag;
    clearMarks();
    drag = null;
    if (cancelled || !started) return;
    clickSuppressUntil = Date.now() + 350;
    if (target && mode && movePageTo(id, target, mode)) {
      toast(mode === "child" ? "已设为下级笔记本" : "页面顺序已调整", "ok");
    }
    renderPageList();
  };
  list.addEventListener("pointerup", (e) => endDrag(e, false));
  list.addEventListener("pointercancel", (e) => endDrag(e, true));
  $("#page-list").addEventListener("contextmenu", (e) => {
    const item = e.target.closest(".pg");
    if (!item) return;
    e.preventDefault();
    const p = getPage(item.dataset.pg);
    markRowFocus(item);
    showMenu(e.clientX, e.clientY, [
      { label: "打开", icon: "page", run: () => selectPage(p.id) },
      {
        label: "新建下级笔记本", icon: "notebook",
        run: () => { createPage(p.sectionId, { parentId: p.id, top: true, title: "无标题页面" }); p.collapsed = false; renderAll(); },
      },
      { label: "上移", icon: "chevron", run: () => movePage(p.id, -1) },
      { label: "下移", icon: "chevron", run: () => movePage(p.id, 1) },
      { label: "降级子页", icon: "chevron", run: () => demotePage(p.id) },
      { label: "升级子页", icon: "chevron", run: () => promotePage(p.id) },
      ...((p.children || []).length ? [{ label: "折叠子页", icon: "chevron", run: () => { p.collapsed = true; markDirty(); renderPageList(); } }] : []),
      ...(p.parentId ? [{ label: "提升到顶层", icon: "outdent", run: () => liftPageToTop(p.id) }] : []),
      { label: "自动生成标题", icon: "text", run: () => forceAutoTitle(p.id) },
      { label: "复制指向页面的链接", icon: "export", run: () => copyPageLink(p) },
      { label: "新建页面", icon: "plus", run: () => { createPage(p.sectionId, { title: "无标题页面", top: true }); renderAll(); } },
      "-",
      {
        label: "重命名",
        icon: "text",
        run: async () => {
          const v = await promptModal("重命名页面", p.title);
          if (v) { p.title = v; markDirty(); renderPageList(); renderCanvas(); }
        },
      },
      { label: "创建副本", icon: "plus", run: () => duplicatePage(p.id) },
      "-",
      {
        label: "移到最近删除",
        icon: "trash",
        danger: true,
        run: async () => {
          const ok = await confirmModal("删除页面", `「${esc(p.title)}」将进入最近删除，可随时恢复。`, "移到最近删除", true);
          if (ok) { deletePage(p.id); renderAll(); }
        },
      },
    ]);
  });
  $("#pl-search").addEventListener("input", (e) => {
    plFilter = e.target.value.trim();
    renderPageList();
  });
  $("#btn-new-page").onclick = () => {
    const sec = preferredSectionId();
    if (!sec) return;
    createPage(sec, { title: "无标题页面", top: true });
    renderAll();
    setTimeout(() => { $("#page-title").focus(); $("#page-title").select(); }, 40);
  };
}

/* ================= 右侧面板 ================= */

export function renderPanel() {
  const page = currentPage();
  if (!page) return;
  $("#app").classList.toggle("panel-open", S.panelOpen);

  const chips = (page.tags || [])
    .map((t) => `<span class="chip">#${esc(t)}<button data-deltag="${esc(t)}">×</button></span>`)
    .join("");
  $("#tag-chips").innerHTML = chips || `<span style="color:var(--muted);font-size:12px">暂无标签</span>`;

  const links = pageLinks(page);
  $("#link-list").innerHTML = links.length
    ? links
        .map((l) => `<div class="link-item ${l.target ? "" : "missing"}" data-link="${esc(l.name)}">${icon("page")}<span>${esc(l.name)}</span>${l.target ? `<small>${esc(l.target.title)}</small>` : "<small>未创建</small>"}</div>`)
        .join("")
    : `<div style="color:var(--muted);font-size:12px">正文里输入 [[页面名]] 建立链接</div>`;

  const backs = backlinks(page);
  $("#backlink-list").innerHTML = backs.length
    ? backs.map((b) => `<div class="link-item" data-gopage="${b.id}">${icon("page")}<span>${esc(b.title)}</span></div>`).join("")
    : `<div style="color:var(--muted);font-size:12px">还没有其他页面提到本页</div>`;

  const blocks = page.blocks || [];
  const chars = blocks.reduce((n, b) => n + blockChars(b), 0);
  const tables = blocks.filter((b) => b.type === "table").length;
  $("#page-kv").innerHTML = `
    <div><dt>创建</dt><dd>${new Date(page.created || Date.now()).toLocaleString("zh-CN")}</dd></div>
    <div><dt>更新</dt><dd>${new Date(page.updated || Date.now()).toLocaleString("zh-CN")}</dd></div>
    <div><dt>内容</dt><dd>${blocks.length} 个块 · ${chars} 字${tables ? ` · ${tables} 个表格` : ""}</dd></div>
    <div><dt>所属</dt><dd>${esc(getNotebook(page.notebookId)?.name || "")} / ${esc(currentSection()?.name || "")}</dd></div>`;
}

function blockChars(b) {
  if (b.type === "text") return stripHtml(b.html || "").length;
  if (b.type === "todo") return (b.items || []).reduce((n, i) => n + (i.text || "").length, 0);
  if (b.type === "code") return (b.code || "").length;
  if (b.type === "table") {
    const sh = b.sheets?.[b.active];
    return sh ? sh.rows.reduce((n, r) => n + r.join("").length, 0) : 0;
  }
  return 0;
}

export function pageText(page) {
  return (page.blocks || [])
    .map((b) => {
      if (b.type === "text") return stripHtml(b.html || "");
      if (b.type === "combo") return `${stripHtml(b.html || "")} ${(b.items || []).map((i) => i.name || "").join(" ")}`;
      if (b.type === "todo") return (b.items || []).map((i) => i.text).join(" ");
      if (b.type === "code") return b.code || "";
      if (b.type === "table") {
        const sh = b.sheets?.[b.active];
        return sh ? sh.rows.flat().join(" ") : "";
      }
      if (b.type === "image") return b.caption || "";
      if (b.type === "file") return b.name || "";
      return "";
    })
    .join("\n");
}

function pageLinks(page) {
  const text = pageText(page);
  const names = new Set();
  for (const m of text.matchAll(/\[\[([^\]\n]{1,40})\]\]/g)) names.add(m[1].trim());
  return [...names].map((name) => ({ name, target: allPages().find((p) => p.title === name) }));
}

function backlinks(page) {
  const title = (page.title || "").trim();
  if (!title) return [];
  return allPages().filter((p) => p.id !== page.id && pageText(p).includes(`[[${title}]]`));
}

export function bindPanel() {
  $("#btn-panel-close").onclick = () => togglePanel(false);
  $$(".panel-tab").forEach((tab) => {
    tab.onclick = () => {
      $$(".panel-tab").forEach((t) => t.classList.toggle("is-on", t === tab));
      const hist = tab.dataset.ptab === "history";
      $("#panel-info").hidden = hist;
      $("#panel-history").hidden = !hist;
      if (hist) renderVersions();
    };
  });
  $("#tag-input").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const v = e.target.value.trim().replace(/^#/, "");
    if (!v) return;
    const page = currentPage();
    page.tags = page.tags || [];
    if (!page.tags.includes(v)) page.tags.push(v);
    e.target.value = "";
    markDirty();
    renderPanel();
    renderSidebar();
  });
  $("#tag-chips").addEventListener("click", (e) => {
    const del = e.target.closest("[data-deltag]");
    if (!del) return;
    const page = currentPage();
    page.tags = page.tags.filter((t) => t !== del.dataset.deltag);
    markDirty();
    renderPanel();
  });
  $("#link-list").addEventListener("click", (e) => {
    const item = e.target.closest("[data-link]");
    if (!item) return;
    const name = item.dataset.link;
    const target = allPages().find((p) => p.title === name);
    if (target) selectPage(target.id);
    else toast(`还没有名为「${name}」的页面`);
  });
  $("#backlink-list").addEventListener("click", (e) => {
    const item = e.target.closest("[data-gopage]");
    if (item) selectPage(item.dataset.gopage);
  });
}

export function togglePanel(force) {
  S.panelOpen = force === undefined ? !S.panelOpen : force;
  $("#app").classList.toggle("panel-open", S.panelOpen);
  $(".panel-toggle").classList.toggle("is-on", S.panelOpen);
  if (S.panelOpen) renderPanel();
}

export async function renderVersions() {
  const page = currentPage();
  if (!page) return;
  const list = await import("./api.js").then((m) => m.listVersions(page.id));
  $("#version-list").innerHTML = list.length
    ? list
        .map((v) => `<div class="ver" data-ts="${v.ts}"><span>${esc(v.label || v.ts)}</span><small>${(v.size / 1024).toFixed(1)} KB</small></div>`)
        .join("")
    : `<div style="color:var(--muted);font-size:12px;line-height:1.7">暂无历史版本。编辑页面后会自动留存快照（每 2 分钟最多一次）。</div>`;

  $$("#version-list .ver").forEach((el) => {
    el.onclick = async () => {
      const { readVersion } = await import("./api.js");
      const raw = await readVersion(page.id, el.dataset.ts);
      let snap;
      try { snap = JSON.parse(raw); } catch { return; }
      const { openModal, closeModal } = await import("./util.js");
      const text = (snap.blocks || []).map((b) => (b.type === "text" ? stripHtml(b.html || "") : `[${b.type}] ${b.name || ""}`)).join("\n").slice(0, 600);
      openModal({
        title: `历史版本 · ${new Date(Number(el.dataset.ts.slice(0, 13)) || Date.now()).toLocaleString("zh-CN")}`,
        body: `<div style="white-space:pre-wrap;font-size:12.5px;line-height:1.8;color:var(--ink-2)">${esc(text) || "（空版本）"}</div>`,
        foot: `<button class="btn" data-k="cancel">关闭</button><button class="btn primary" data-k="restore">恢复到此版本</button>`,
        onMount: (body, foot) => {
          foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
          foot.querySelector('[data-k="restore"]').onclick = () => {
            page.blocks = snap.blocks || [];
            page.title = snap.title || page.title;
            markDirty();
            closeModal();
            renderAll();
            toast("已恢复到该版本", "ok");
          };
        },
      });
    };
  });
}

/* ================= 汇总渲染 ================= */

export function renderAll() {
  renderSidebar();
  renderPageList();
  renderCanvas();
  renderPanel();
}
