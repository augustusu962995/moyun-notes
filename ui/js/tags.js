/* 行内标签（OneNote 式）：段落级标签 + 跨页面「标签汇总」
 *
 * 数据：文字 / 待办块上的 `b.tags: ["待办", "重要"]`，`b.tagDone: true` 表示「待办」已勾选。
 * 预设标签：待办 / 重要 / 问题 / 想法 / 稍后；也可以输入任意自定义标签。
 * 标签不是页面分类：同一页里的不同段落可以各带各的标签，汇总面板会按标签跨页面收拢。
 */
import { S, currentPage, pushUndo, markDirty, emit, selectPage, sectionPath } from "./store.js";
import { $, icon, esc, stripHtml, toast, openModal, closeModal } from "./util.js";

export const TAG_TYPES = [
  { name: "待办", icon: "todo", cls: "t-todo" },
  { name: "重要", icon: "star", cls: "t-important" },
  { name: "问题", icon: "question", cls: "t-question" },
  { name: "想法", icon: "sticky", cls: "t-idea" },
  { name: "稍后", icon: "flag", cls: "t-later" },
];

const PRESET_ORDER = TAG_TYPES.map((t) => t.name);

export function tagType(name) {
  return TAG_TYPES.find((t) => t.name === name) || { name, icon: "tag", cls: "t-custom" };
}

function tagsOf(b) {
  return Array.isArray(b?.tags) ? b.tags.filter((t) => typeof t === "string" && t.trim()) : [];
}

/** 块顶部标签条：有标签时显示标签行；没有标签时给一个悬停/选中才出现的幽灵「标签」按钮 */
export function renderTagBar(b) {
  if (!["text", "todo"].includes(b?.type)) return "";
  const tags = tagsOf(b);
  if (!tags.length) {
    return `<button type="button" class="blk-tag-ghost" data-tag-add="${esc(b.id)}" title="给这一段加标签（待办 / 重要 / 问题 / 想法…）" aria-label="添加标签">${icon("tag")}</button>`;
  }
  const done = !!b.tagDone;
  const chips = tags
    .map((t) => {
      const meta = tagType(t);
      const isTodo = t === "待办";
      const check = isTodo
        ? `<span class="blk-tag-check ${done ? "is-on" : ""}" data-tag-check="${esc(b.id)}" role="checkbox" aria-checked="${done}" title="${done ? "标记为未完成" : "标记为已完成"}">${icon("check")}</span>`
        : "";
      return `<span class="blk-tag ${meta.cls} ${isTodo && done ? "is-done" : ""}" data-tag="${esc(t)}" contenteditable="false" title="点击修改标签">${check}${icon(meta.icon)}<span class="blk-tag-tx">${esc(t)}</span></span>`;
    })
    .join("");
  return `<div class="blk-tags" contenteditable="false">${chips}<button type="button" class="blk-tag-add" data-tag-add="${esc(b.id)}" title="添加或修改标签">${icon("plus")}<span>标签</span></button></div>`;
}

/** 绑定块标签条的点击 / 勾选 / 打标签（在 renderText / renderTodo 里调用） */
export function bindTagBar(el, b) {
  const bar = el.querySelector(".blk-tags, .blk-tag-ghost");
  if (!bar) return;
  bar.addEventListener("pointerdown", (e) => e.stopPropagation());
  bar.addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const chk = e.target.closest("[data-tag-check]");
    if (chk) { toggleTagDone(currentPage()?.id, b.id); return; }
    if (e.target.closest("[data-tag-add]") || e.target.closest(".blk-tag")) { openTagPicker(b.id); return; }
  });
}

/** 勾选 / 取消「待办」完成状态：进撤销栈、写盘，并就地更新当前页与汇总弹窗里的样式 */
export function toggleTagDone(pageId, blockId) {
  const page = S.db?.pages?.[pageId] || (pageId === S.pageId ? currentPage() : null);
  const b = page?.blocks?.find((x) => x.id === blockId);
  if (!page || !b || !tagsOf(b).includes("待办")) return null;
  pushUndo(page, b.tagDone ? "取消已完成" : "标记待办已完成");
  b.tagDone = !b.tagDone;
  markDirty();
  document.querySelectorAll(`.block[data-id="${blockId}"]`).forEach((el) => {
    el.classList.toggle("is-tagdone", !!b.tagDone);
    el.querySelectorAll("[data-tag-check]").forEach((c) => {
      c.classList.toggle("is-on", !!b.tagDone);
      c.setAttribute("aria-checked", String(!!b.tagDone));
      c.title = b.tagDone ? "标记为未完成" : "标记为已完成";
    });
    el.querySelectorAll(".blk-tag.t-todo").forEach((chip) => chip.classList.toggle("is-done", !!b.tagDone));
  });
  return b.tagDone;
}

/** 标签选择弹窗：预设多选 + 自定义标签 + 清空 */
export function openTagPicker(blockId) {
  const page = currentPage();
  const b = page?.blocks?.find((x) => x.id === blockId);
  if (!page || !b) return;
  let chosen = tagsOf(b).slice();

  const paint = (body) => {
    body.querySelectorAll("[data-tag-preset]").forEach((btn) => {
      const on = chosen.includes(btn.dataset.tagPreset);
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    const cur = body.querySelector("#tag-pick-cur");
    if (cur) {
      cur.innerHTML = chosen.length
        ? chosen.map((t) => `<span class="blk-tag ${tagType(t).cls}" data-pick-rm="${esc(t)}" title="点击移除">${icon(tagType(t).icon)}<span class="blk-tag-tx">${esc(t)}</span><span class="blk-tag-x">×</span></span>`).join("")
        : `<span class="tag-pick-none">还没有选标签</span>`;
    }
  };

  const apply = () => {
    const orig = tagsOf(b);
    const same = orig.length === chosen.length && orig.every((t) => chosen.includes(t));
    if (same) return false;
    pushUndo(page, "设置标签");
    if (chosen.length) b.tags = chosen.slice(); else delete b.tags;
    if (!chosen.includes("待办")) delete b.tagDone;
    markDirty();
    emit("page", { pageId: S.pageId, opts: {} });
    return true;
  };

  openModal({
    title: "标签",
    body: `<div class="tag-pick">
      <p class="tag-pick-hint">给这一段加上标签，可以多选；在「标签汇总」里跨页面查看所有待办、重要、问题、想法…</p>
      <div class="tag-pick-grid">${TAG_TYPES.map((t) => `<button type="button" class="tag-pick-item ${t.cls}" data-tag-preset="${esc(t.name)}" aria-pressed="false">${icon(t.icon)}<span>${esc(t.name)}</span></button>`).join("")}</div>
      <label class="tag-pick-custom">自定义标签
        <span class="tag-pick-custom-row">
          <input id="tag-pick-input" maxlength="16" placeholder="如：客户A、待报销" autocomplete="off" />
          <button type="button" class="btn" id="tag-pick-add">添加</button>
        </span>
      </label>
      <div class="tag-pick-curlabel">已选标签（点一下移除）</div>
      <div class="tag-pick-cur" id="tag-pick-cur"></div>
    </div>`,
    foot: `<button class="btn" data-k="clear">清空</button><button class="btn" data-k="summary">标签汇总…</button><button class="btn primary" data-k="ok">完成</button>`,
    onMount: (body, foot) => {
      paint(body);
      body.addEventListener("click", (e) => {
        const p = e.target.closest("[data-tag-preset]");
        if (p) {
          const name = p.dataset.tagPreset;
          chosen = chosen.includes(name) ? chosen.filter((x) => x !== name) : [...chosen, name];
          paint(body);
          return;
        }
        const rm = e.target.closest("[data-pick-rm]");
        if (rm) { chosen = chosen.filter((x) => x !== rm.dataset.pickRm); paint(body); }
      });
      const input = body.querySelector("#tag-pick-input");
      const addCustom = () => {
        const name = String(input.value || "").trim().replace(/^#+/, "").slice(0, 16);
        if (!name) return;
        if (!chosen.includes(name)) chosen.push(name);
        input.value = "";
        paint(body);
        input.focus();
      };
      body.querySelector("#tag-pick-add").onclick = addCustom;
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); addCustom(); }
      });
      foot.querySelector('[data-k="clear"]').onclick = () => { chosen = []; paint(body); };
      foot.querySelector('[data-k="summary"]').onclick = () => { apply(); closeModal(); openTagSummary(); };
      foot.querySelector('[data-k="ok"]').onclick = () => { apply(); closeModal(); };
    },
  });
}

/* ---------------- 标签汇总 ---------------- */

function snippetOf(b) {
  let text = "";
  if (b.type === "todo") text = (b.items || []).map((i) => i.text || "").filter(Boolean).join("；");
  else text = stripHtml(b.html || "");
  text = text.replace(/\s+/g, " ").trim();
  if (!text) return "（空段落）";
  return text.length > 140 ? `${text.slice(0, 140)}…` : text;
}

function collectTaggedItems() {
  const out = [];
  const seenPages = new Set();
  const walkPages = (ids, nbName, secName) => {
    for (const pid of ids || []) {
      const p = S.db.pages?.[pid];
      if (!p || seenPages.has(pid)) continue;
      seenPages.add(pid);
      for (const b of p.blocks || []) {
        if (!["text", "todo"].includes(b.type)) continue;
        const tags = tagsOf(b);
        if (!tags.length) continue;
        out.push({
          pageId: p.id, pageTitle: p.title || "无标题页面", path: `${nbName} / ${secName}`,
          blockId: b.id, tags, done: !!b.tagDone, text: snippetOf(b),
        });
      }
      walkPages(p.children, nbName, secName);
    }
  };
  const walkSecs = (list, nbName, trail) => {
    for (const sec of list || []) {
      const secName = [...trail, sec.name].filter(Boolean).join(" / ");
      walkPages(sec.pages, nbName, secName);
      walkSecs(sec.children, nbName, [...trail, sec.name]);
    }
  };
  for (const nb of S.db.notebooks || []) walkSecs(nb.sections, nb.name || "笔记本", []);
  return out;
}

/** 跳转到某一页的某个块并闪一下（汇总面板点击条目） */
export function jumpToPageBlock(pageId, blockId) {
  const appView = document.body.dataset.view;
  if (appView && appView !== "editor") window.dispatchEvent(new CustomEvent("inknote:goto-editor"));
  if (S.pageId !== pageId) selectPage(pageId);
  else emit("page", { pageId, opts: {} });
  setTimeout(() => {
    const el = document.querySelector(`.block[data-id="${blockId}"]`);
    if (!el) return;
    try { el.scrollIntoView({ block: "center", behavior: "smooth" }); } catch {}
    el.classList.add("is-tag-focus");
    setTimeout(() => el.classList.remove("is-tag-focus"), 1900);
  }, 90);
}

export function openTagSummary(initialFilter = "all") {
  let filter = initialFilter || "all";

  openModal({
    title: "标签汇总",
    wide: true,
    body: `<div class="tag-sum-host" id="tag-sum-host"></div>`,
    foot: `<button class="btn" data-k="close">关闭</button>`,
    onMount: (body, foot) => {
      const host = body.querySelector("#tag-sum-host");
      const paint = () => {
        const items = collectTaggedItems();
        const counts = new Map();
        for (const it of items) for (const t of new Set(it.tags)) counts.set(t, (counts.get(t) || 0) + 1);
        const tagNames = [...counts.keys()].sort((a, b) => {
          const ia = PRESET_ORDER.indexOf(a), ib = PRESET_ORDER.indexOf(b);
          if (ia >= 0 && ib >= 0) return ia - ib;
          if (ia >= 0) return -1;
          if (ib >= 0) return 1;
          return a.localeCompare(b, "zh-CN");
        });
        if (filter !== "all" && !counts.has(filter)) filter = "all";
        const pageIds = new Set(items.map((x) => x.pageId));
        const todoItems = items.filter((x) => x.tags.includes("待办"));
        const todoOpen = todoItems.filter((x) => !x.done).length;
        const todoDone = todoItems.length - todoOpen;

        const chipsHtml = [
          `<button type="button" class="tag-sum-chip ${filter === "all" ? "is-on" : ""}" data-sum-filter="all">全部 <em>${items.length}</em></button>`,
          ...tagNames.map((t) => {
            const meta = tagType(t);
            return `<button type="button" class="tag-sum-chip ${meta.cls} ${filter === t ? "is-on" : ""}" data-sum-filter="${esc(t)}">${icon(meta.icon)}${esc(t)} <em>${counts.get(t)}</em></button>`;
          }),
        ].join("");

        if (!items.length) {
          host.innerHTML = `<div class="tag-sum-empty">
            <div class="tag-sum-empty-title">还没有带标签的内容</div>
            <p>在任意一段文字或待办上点块右上角的「标签」按钮（或右键 →「标签…」），可以加上 <b>待办 / 重要 / 问题 / 想法 / 稍后</b>，也可以自己输入标签；加过的标签会在这里跨页面汇总。</p>
          </div>`;
          return;
        }

        const list = filter === "all" ? items : items.filter((x) => x.tags.includes(filter));
        const sorted = list
          .map((x, i) => ({ x, i }))
          .sort((a, b) => {
            const da = a.x.tags.includes("待办") && a.x.done ? 1 : 0;
            const db2 = b.x.tags.includes("待办") && b.x.done ? 1 : 0;
            return da - db2 || a.i - b.i;
          })
          .map((o) => o.x);

        const rowsHtml = sorted
          .map((it) => {
            const done = it.tags.includes("待办") && it.done;
            const check = it.tags.includes("待办")
              ? `<span class="blk-tag-check ${done ? "is-on" : ""}" data-sum-check role="checkbox" aria-checked="${done}" title="${done ? "标记为未完成" : "标记为已完成"}">${icon("check")}</span>`
              : "";
            const chips = it.tags
              .map((t) => {
                const meta = tagType(t);
                return `<span class="blk-tag ${meta.cls} ${t === "待办" && done ? "is-done" : ""}" data-sum-tag="${esc(t)}" role="button" title="只看「${esc(t)}」标签">${icon(meta.icon)}<span class="blk-tag-tx">${esc(t)}</span></span>`;
              })
              .join("");
            return `<div class="tag-row ${done ? "is-done" : ""}" data-page="${esc(it.pageId)}" data-block="${esc(it.blockId)}" role="button" tabindex="0">
              <div class="tag-row-main">
                <div class="tag-row-chips">${check}${chips}</div>
                <div class="tag-row-text">${esc(it.text)}</div>
                <div class="tag-row-meta">${esc(it.pageTitle)} · ${esc(it.path)}</div>
              </div>
              <span class="tag-row-go">${icon("chevron")}</span>
            </div>`;
          })
          .join("");

        host.innerHTML = `<div class="tag-sum">
          <div class="tag-sum-stats">
            共 <b>${items.length}</b> 条带标签内容 · 来自 <b>${pageIds.size}</b> 个页面
            ${todoItems.length ? ` · 待办 <b>${todoOpen}</b> 项未完成${todoDone ? ` / ${todoDone} 项已完成` : ""}` : ""}
          </div>
          <div class="tag-sum-chips">${chipsHtml}</div>
          <div class="tag-sum-list">${rowsHtml || `<div class="tag-sum-empty">这个标签下还没有内容。</div>`}</div>
        </div>`;
      };

      foot.querySelector('[data-k="close"]').onclick = () => closeModal();
      body.addEventListener("click", (e) => {
        const f = e.target.closest("[data-sum-filter]");
        if (f) { filter = f.dataset.sumFilter; paint(); return; }
        const row = e.target.closest(".tag-row");
        if (!row) return;
        if (e.target.closest("[data-sum-check]")) {
          toggleTagDone(row.dataset.page, row.dataset.block);
          const keep = host.querySelector(".tag-sum-list")?.scrollTop || 0;
          paint();
          const list = host.querySelector(".tag-sum-list");
          if (list) list.scrollTop = keep;
          return;
        }
        const tagEl = e.target.closest("[data-sum-tag]");
        if (tagEl) { filter = tagEl.dataset.sumTag; paint(); return; }
        closeModal();
        jumpToPageBlock(row.dataset.page, row.dataset.block);
      });
      body.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const row = e.target.closest(".tag-row");
        if (!row || e.target.closest("[data-sum-tag]")) return;
        e.preventDefault();
        closeModal();
        jumpToPageBlock(row.dataset.page, row.dataset.block);
      });
      paint();
    },
  });
}
