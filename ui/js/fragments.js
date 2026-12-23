/* 碎片归位：时间线速记视图 + 把一页里的文字碎片整理成新页面
   ------------------------------------------------------------------
   - 碎片 = 页面里的文字块（text / combo）。所有页面都可被收进时间线，只读聚合，不改数据。
   - 「碎片归位」把当前页按画布顺序排列的多个文字块合并为一篇新页面，放进指定分区，
     可选把原碎片从当前页移除，形成「速记箱 → 整理成页 → 归档到笔记本」的闭环。 */
import { S, currentPage, getSection, createPage, selectPage, markDirty } from "./store.js";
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

/** 时间线速记：按日期分组列出全库文字碎片，点一条跳到对应页面并定位到该块 */
export function openFragmentTimeline() {
  const frags = collectFragments();
  const groups = [];
  for (const f of frags) {
    const label = dayLabel(f.ts);
    let g = groups[groups.length - 1];
    if (!g || g.label !== label) { g = { label, items: [] }; groups.push(g); }
    g.items.push(f);
  }
  const body = frags.length
    ? `<div class="frag-hint">共 ${frags.length} 条文字碎片 · 点一条跳到所在页面</div>
       <div class="frag-list">${groups.map((g) => `
         <div class="frag-day">${esc(g.label)}</div>
         ${g.items.map((f) => `
           <div class="frag-item" role="button" tabindex="0" data-goto="${esc(f.pageId)}" data-block="${esc(f.blockId)}">
             <div class="frag-text">${esc(f.text.length > 110 ? f.text.slice(0, 110) + "…" : f.text)}</div>
             <div class="frag-meta"><span class="frag-src">${esc(f.title)}${f.tags?.length ? ` · ${esc(f.tags.slice(0, 3).map((t) => "#" + t).join(" "))}` : ""}</span><span>${esc(fmtTime(f.ts))}</span></div>
           </div>`).join("")}`).join("")}
       </div>`
    : `<div class="frag-empty">还没有文字碎片。在任意页面写下一段文字，或在手机端用底部速记条记一条，这里就会出现。</div>`;
  openModal({
    title: "时间线速记",
    wide: true,
    body,
    foot: `<button class="btn primary" data-k="cancel">关闭</button>`,
    onMount: (b, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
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
      b.querySelectorAll(".frag-item").forEach((el) => {
        el.onclick = () => go(el);
        el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(el); } };
      });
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
