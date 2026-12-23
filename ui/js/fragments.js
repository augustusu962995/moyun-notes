/* 碎片归位：时间线速记视图 + 把一页里的文字碎片整理成新页面
   ------------------------------------------------------------------
   - 碎片 = 页面里的文字块（text / combo）。所有页面都可被收进时间线，只读聚合，不改数据。
   - 「碎片归位」把当前页按画布顺序排列的多个文字块合并为一篇新页面，放进指定分区，
     可选把原碎片从当前页移除，形成「速记箱 → 整理成页 → 归档到笔记本」的闭环。 */
import { S, currentPage, getSection, createPage, selectPage, markDirty, findInboxSection } from "./store.js";
import { esc, stripHtml, openModal, closeModal, toast, fmtTime } from "./util.js";

/** 收集全库文字碎片（按页面更新时间倒序） */
export function collectFragments(limit = 160) {
  const out = [];
  for (const pg of Object.values(S.db.pages || {})) {
    if (!pg || pg.trashed) continue;
    for (const b of pg.blocks || []) {
      if (!b || (b.type !== "text" && b.type !== "combo")) continue;
      const plain = stripHtml(b.html || "").replace(/\s+/g, " ").trim();
      if (!plain) continue;
      out.push({
        pageId: pg.id,
        blockId: b.id,
        title: pg.title || "无标题页面",
        text: plain,
        ts: pg.updated || pg.created || 0,
        tags: pg.tags || [],
        sectionId: pg.sectionId || "",
        isQuick: pg.id === S.db.prefs?.quickInboxPageId || pg.title === "速记箱",
      });
    }
  }
  out.sort((a, b) => b.ts - a.ts);
  return out.slice(0, limit);
}

function dayLabel(ts) {
  if (!ts) return "更早";
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const y = d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${sameDay ? "今天 · " : ""}${y}${d.getMonth() + 1}月${d.getDate()}日`;
}

function inboxSectionIdSet() {
  const inbox = findInboxSection();
  const ids = new Set();
  const walk = (sec) => { if (!sec) return; ids.add(sec.id); (sec.children || []).forEach(walk); };
  walk(inbox);
  return ids;
}

/** 时间线速记：按日期分组列出全库文字碎片；支持关键词搜索、标签筛选与来源范围（全部 / 速记箱 / 收件箱分区） */
export function openFragmentTimeline() {
  const all = collectFragments(400);
  if (!all.length) {
    openModal({
      title: "时间线速记",
      wide: true,
      body: `<div class="frag-empty">还没有文字碎片。在任意页面写下一段文字，或在手机端用底部速记条记一条，这里就会出现。</div>`,
      foot: `<button class="btn primary" data-k="cancel">关闭</button>`,
      onMount: (b, foot) => { foot.querySelector('[data-k="cancel"]').onclick = () => closeModal(); },
    });
    return;
  }
  const inInbox = inboxSectionIdSet();
  for (const f of all) f.inInbox = inInbox.has(f.sectionId);
  const tagCount = new Map();
  for (const f of all) for (const t of f.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  const topTags = [...tagCount.entries()].sort((a2, b2) => b2[1] - a2[1] || a2[0].localeCompare(b2[0], "zh-CN")).slice(0, 12);
  const state = { q: "", scope: "all", tag: "" };
  const hasQuick = all.some((f) => f.isQuick);
  const hasInbox = all.some((f) => f.inInbox);

  const body = `
    <div class="frag-toolbar">
      <label class="frag-search"><svg class="mini"><use href="#i-search"/></svg><input id="frag-q" type="text" placeholder="搜索碎片内容 / 页面标题 / 标签…" autocomplete="off" /></label>
      <select id="frag-scope" class="frag-scope" title="按来源范围筛选">
        <option value="all">全部页面</option>
        <option value="quick" ${hasQuick ? "" : "disabled"}>仅速记箱</option>
        <option value="inbox" ${hasInbox ? "" : "disabled"}>仅收件箱分区</option>
      </select>
    </div>
    <div class="frag-tags" id="frag-tags"></div>
    <div class="frag-hint" id="frag-hint"></div>
    <div class="frag-list" id="frag-list"></div>`;

  openModal({
    title: "时间线速记",
    wide: true,
    body,
    foot: `<button class="btn primary" data-k="cancel">关闭</button>`,
    onMount: (b, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      const qI = b.querySelector("#frag-q");
      const scopeI = b.querySelector("#frag-scope");
      const tagsBox = b.querySelector("#frag-tags");
      const hint = b.querySelector("#frag-hint");
      const list = b.querySelector("#frag-list");

      const render = () => {
        const q = state.q.trim().toLowerCase();
        const frags = all.filter((f) => {
          if (state.scope === "quick" && !f.isQuick) return false;
          if (state.scope === "inbox" && !f.inInbox) return false;
          if (state.tag && !f.tags.includes(state.tag)) return false;
          if (q) {
            const hay = `${f.text} ${f.title} ${f.tags.join(" ")}`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        const filtered = !!(q || state.scope !== "all" || state.tag);
        tagsBox.innerHTML =
          `<button class="frag-tag ${!state.tag ? "is-on" : ""}" data-tag="">全部标签</button>` +
          topTags.map(([t, n]) => `<button class="frag-tag ${state.tag === t ? "is-on" : ""}" data-tag="${esc(t)}">#${esc(t)}<em>${n}</em></button>`).join("");
        hint.textContent = `共 ${all.length} 条碎片${filtered ? ` · 当前匹配 ${frags.length} 条` : ""} · 点一条跳到所在页面并定位`;
        if (!frags.length) {
          list.innerHTML = `<div class="frag-empty">没有匹配的碎片，换个关键词或清除筛选试试。</div>`;
          return;
        }
        const groups = [];
        for (const f of frags) {
          const label = dayLabel(f.ts);
          let g = groups[groups.length - 1];
          if (!g || g.label !== label) { g = { label, items: [] }; groups.push(g); }
          g.items.push(f);
        }
        list.innerHTML = groups.map((g) => `
          <div class="frag-day">${esc(g.label)}</div>
          ${g.items.map((f) => `
            <div class="frag-item" role="button" tabindex="0" data-goto="${esc(f.pageId)}" data-block="${esc(f.blockId)}">
              <div class="frag-text">${esc(f.text.length > 110 ? f.text.slice(0, 110) + "…" : f.text)}</div>
              <div class="frag-meta"><span class="frag-src">${esc(f.title)}${f.tags?.length ? ` · ${esc(f.tags.slice(0, 3).map((t) => "#" + t).join(" "))}` : ""}</span><span>${esc(fmtTime(f.ts))}</span></div>
            </div>`).join("")}`).join("");
      };

      const go = (el) => {
        const pageId = el.dataset.goto;
        const blockId = el.dataset.block;
        if (!S.db.pages[pageId]) return;
        closeModal();
        selectPage(pageId);
        setTimeout(() => {
          const be = document.querySelector(`.block[data-id="${CSS.escape(blockId)}"]`);
          if (be) {
            be.scrollIntoView({ block: "center", behavior: "smooth" });
            be.classList.add("is-active");
            setTimeout(() => be.classList.remove("is-active"), 1600);
          }
        }, 120);
      };

      qI.addEventListener("input", () => { state.q = qI.value; render(); });
      qI.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); list.querySelector(".frag-item")?.click(); }
      });
      scopeI.addEventListener("change", () => { state.scope = scopeI.value; render(); });
      tagsBox.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-tag]");
        if (!btn) return;
        state.tag = state.tag === btn.dataset.tag ? "" : btn.dataset.tag;
        render();
      });
      list.addEventListener("click", (e) => {
        const el = e.target.closest(".frag-item");
        if (el) go(el);
      });
      list.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const el = e.target.closest(".frag-item");
        if (el) { e.preventDefault(); go(el); }
      });
      render();
      // 桌面端自动聚焦搜索框便于直接输入；手机端不自动聚焦，避免键盘一弹出就把碎片列表盖住
      const compact = !!(window.matchMedia && window.matchMedia("(max-width: 640px)").matches);
      if (!compact) setTimeout(() => { try { qI.focus({ preventScroll: true }); } catch {} }, 80);
    },
  });
}

function collectSections() {
  const out = [];
  for (const nb of S.db.notebooks || []) {
    const walk = (list, trail) => {
      for (const sec of list || []) {
        out.push({ id: sec.id, label: trail.length ? `${trail.join(" / ")} / ${sec.name}` : `${nb.name} / ${sec.name}` });
        if (sec.children?.length) walk(sec.children, [...trail, sec.name]);
      }
    };
    walk(nb.sections || [], []);
  }
  return out;
}

/** 当前页可整理的文字碎片（按画布顺序：先上后下、先左后右） */
export function pageFragments(page) {
  const list = (page?.blocks || []).filter((b) => b && (b.type === "text" || b.type === "combo") && stripHtml(b.html || "").trim());
  return list.slice().sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0));
}

/** 碎片归位：把当前页的文字块合并成一篇新页面（选择目标分区 / 标题 / 是否移除原碎片） */
export function openOrganizeFragments() {
  const src = currentPage();
  if (!src) { toast("先打开一个有内容的页面", "err"); return; }
  const list = pageFragments(src);
  if (!list.length) { toast("当前页面没有可整理的文字碎片", "err"); return; }
  const secs = collectSections();
  if (!secs.length) { toast("还没有可归档的分区", "err"); return; }
  const firstText = stripHtml(list[0].html || "").replace(/\s+/g, " ").trim();
  const defaultTitle = String(src.title || "").trim() === "速记箱" || !String(src.title || "").trim() || src.title === "无标题页面"
    ? firstText.slice(0, 16)
    : `${src.title} · 整理`;
  const defSec = S.sectionId && secs.some((x) => x.id === S.sectionId) ? S.sectionId : secs[0].id;
  const body = `<div class="organize-form">
      <div class="frag-hint">把当前页面的 <b>${list.length}</b> 个文字块按画布顺序合并为一篇新页面。</div>
      <label>新页面标题
        <input type="text" id="org-title" value="${esc(defaultTitle)}" placeholder="输入新页面标题" />
      </label>
      <label>归位到分区
        <select id="org-sec">${secs.map((s) => `<option value="${esc(s.id)}" ${s.id === defSec ? "selected" : ""}>${esc(s.label)}</option>`).join("")}</select>
      </label>
      <label class="chk"><input type="checkbox" id="org-remove" checked /> 整理后从本页移除这些碎片（推荐）</label>
    </div>`;
  openModal({
    title: "碎片归位 · 整理成新页面",
    wide: true,
    body,
    foot: `<button class="btn" data-k="cancel">取消</button><button class="btn primary" data-k="ok">整理并归位</button>`,
    onMount: (b, foot) => {
      const titleI = b.querySelector("#org-title");
      const secI = b.querySelector("#org-sec");
      const rmI = b.querySelector("#org-remove");
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      foot.querySelector('[data-k="ok"]').onclick = () => {
        const title = (titleI.value || "").trim().slice(0, 80) || defaultTitle;
        const secId = secI.value;
        if (!getSection(secId)) { toast("目标分区不存在", "err"); return; }
        const ids = new Set(list.map((x) => x.id));
        // 合并：每个碎片包一层 div，保留原有行内样式（字号/颜色/加粗），段间自动成段
        const merged = list.map((x) => `<div>${x.html || ""}</div>`).join("<div><br></div>");
        const np = createPage(secId, {
          title,
          blocks: [{ id: `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, type: "text", x: 0, y: 0, html: merged }],
        });
        if (!np) { toast("创建页面失败", "err"); return; }
        if (rmI.checked) {
          src.blocks = (src.blocks || []).filter((x) => !ids.has(x.id));
          src.updated = Date.now();
        }
        markDirty();
        closeModal();
        selectPage(np.id);
        toast(`已把 ${list.length} 个碎片整理到「${title}」`, "ok");
      };
      setTimeout(() => { try { titleI.focus(); titleI.select(); } catch {} }, 60);
    },
  });
}
