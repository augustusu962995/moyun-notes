/* 在线表格块：可直接输入、增删行列、粘贴 Excel 数据，支持 OneNote 式表格嵌套
   （单元格里可以再放表格，最多 3 层；每层独立增删行列 / 列宽 / 行高 / 首行标题）。
   与 table.js 的区别：table.js 是本地 Excel 文件的只读预览，这里是可编辑的表格。

   数据模型（向下兼容旧数据）：
     rows[r][c] = "文字"                         普通单元格
     rows[r][c] = { text: "文字", table: { … } } 含嵌套表格的单元格（table 结构与根表相同） */

import { S, currentPage, markDirty, pushUndo, pushUndoGrouped } from "./store.js";
import { esc, icon, toast, normDateText } from "./util.js";
import { renderCanvas } from "./blocks.js";

const MAX_ROWS = 300;
const MAX_COLS = 40;
const MAX_TABLE_DEPTH = 3;

export const isSubCell = (v) =>
  !!v && typeof v === "object" && !Array.isArray(v) && !!v.table && typeof v.table === "object";

const normText = (v) => (v == null ? "" : typeof v === "string" ? v : String(v));

/** 把含嵌套子表的单元格摊平成文本（预览表格不支持嵌套，保留子表文字不丢内容） */
function flatCellText(v, depth = 0) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v !== "object" || depth > 3) return String(v);
  const base = normText(v.text);
  if (!v.table || !Array.isArray(v.table.rows)) return base;
  const sub = v.table.rows.slice(0, 12).map((row) =>
    (Array.isArray(row) ? row : []).slice(0, 40).map((c) => flatCellText(c, depth + 1)).join("\t")
  ).filter((line) => line.trim()).join("\n");
  return sub ? (base ? base + "\n" : "") + sub : base;
}

/** 在线表格 → 只读预览表格（可再转回在线表格；Ctrl+Z 撤销） */
export function convertGridToPreview(b) {
  const page = currentPage();
  if (!page || !b || b.type !== "grid") return null;
  const rows = (Array.isArray(b.rows) ? b.rows : []).map((row) =>
    (Array.isArray(row) ? row : []).map((cell) => flatCellText(cell))
  );
  const cols = Math.max(Number(b.cols) || 0, ...rows.map((r) => r.length), 0);
  const padded = rows.map((r) => {
    const arr = r.slice(0, cols);
    while (arr.length < cols) arr.push("");
    return arr;
  });
  if (!padded.length || cols < 1) { toast("表格是空的，无需转换", "err"); return null; }
  const next = {
    id: b.id,
    type: "table",
    name: "在线表格预览.xlsx",
    mode: "embed",
    source: { path: "", ext: "" },
    x: Number(b.x) || 0, y: Number(b.y) || 0,
    w: Math.max(420, Math.min(980, Number(b.w) || 720)),
    h: Math.min(560, Math.max(160, padded.length * 30 + 90)),
    sheets: [{ name: "Sheet1", rows: padded, cols }],
    active: 0, density: "comfortable",
    headerRow: b.headerRow !== false,
    showRowNo: false, formulas: {}, truncated: false,
  };
  const i = page.blocks.findIndex((x) => x.id === b.id);
  if (i < 0) return null;
  pushUndo();
  page.blocks.splice(i, 1, next);
  S.selBlock = next.id;
  markDirty();
  renderCanvas();
  toast("已转回预览表格（可再点「转为在线表格」编辑；Ctrl+Z 可撤销）", "ok");
  return next;
}

export function makeGrid(rows = 3, cols = 3) {
  return {
    rows: Array.from({ length: rows }, () => Array.from({ length: cols }, () => "")),
    cols,
    headerRow: true,
    widths: [],
    heights: [],
    pad: "m",
  };
}

function makeNestedGrid() {
  return {
    rows: [["", ""], ["", ""]],
    cols: 2,
    headerRow: false,
    widths: [],
    heights: [],
    pad: "s",
  };
}

function normalizeCell(v, depth) {
  if (isSubCell(v)) {
    if (depth >= MAX_TABLE_DEPTH + 1) return normText(v.text);
    return { text: normText(v.text), table: normalizeGridCore(v.table, depth + 1) };
  }
  return normText(v);
}

function normalizeGridCore(b, depth) {
  if (!b || typeof b !== "object") b = {};
  if (!Array.isArray(b.rows) || !b.rows.length) b.rows = [["", ""], ["", ""]];
  b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map((v) => normalizeCell(v, depth)) : [normalizeCell(r, depth)]));
  const widest = Math.max(...b.rows.map((r) => r.length), 1);
  b.cols = Math.min(MAX_COLS, Math.max(Number(b.cols) || 0, widest));
  for (const r of b.rows) {
    while (r.length < b.cols) r.push("");
    r.length = b.cols;
  }
  b.headerRow = b.headerRow !== false;
  if (!Array.isArray(b.widths)) b.widths = [];
  if (!Array.isArray(b.heights)) b.heights = [];
  b.widths = b.widths.slice(0, b.cols).map((w) => Math.max(0, Math.round(Number(w) || 0)));
  b.heights = b.heights.slice(0, b.rows.length).map((h) => Math.max(0, Math.round(Number(h) || 0)));
  b.pad ||= "m";
  return b;
}

export function normalizeGrid(b) {
  return normalizeGridCore(b, 0);
}

export function gridInsertRow(b, at = b.rows.length) {
  if (b.rows.length >= MAX_ROWS) return toast(`最多 ${MAX_ROWS} 行`, "err");
  const i = Math.max(0, Math.min(at, b.rows.length));
  b.rows.splice(i, 0, Array.from({ length: b.cols }, () => ""));
  if (b.heights.length) b.heights.splice(Math.min(i, b.heights.length), 0, 0);
  markDirty();
  return i;
}

export function gridInsertCol(b, at = b.cols) {
  if (b.cols >= MAX_COLS) return toast(`最多 ${MAX_COLS} 列`, "err");
  const c = Math.max(0, Math.min(at, b.cols));
  for (const r of b.rows) r.splice(c, 0, "");
  b.cols += 1;
  if (b.widths.length) b.widths.splice(c, 0, 0);
  markDirty();
  return c;
}

export function gridDeleteRow(b, at) {
  if (b.rows.length <= 1) return toast("至少要留一行", "err");
  b.rows.splice(at, 1);
  if (b.heights.length) b.heights.splice(at, 1);
  markDirty();
}

export function gridDeleteCol(b, at) {
  if (b.cols <= 1) return toast("至少要留一列", "err");
  for (const r of b.rows) r.splice(at, 1);
  b.cols -= 1;
  if (b.widths.length) b.widths.splice(at, 1);
  markDirty();
}

/* ---------------- 嵌套路径工具 ----------------
   根表 path = ""；单元格里的子表 path = "r:c"（外层 path 非空时再拼 "/r:c"）。 */
function gridAtPath(root, path) {
  let g = root;
  let depth = 0;
  for (const seg of String(path || "").split("/").filter(Boolean)) {
    const [r, c] = seg.split(":").map(Number);
    const cell = g.rows?.[r]?.[c];
    if (!isSubCell(cell)) break;
    g = cell.table;
    depth += 1;
  }
  return { grid: g, depth };
}

const cellPathOf = (path, r, c) => (path ? `${path}/${r}:${c}` : `${r}:${c}`);

function firstChildWithClass(el, cls) {
  for (const c of el?.children || []) if (c.classList?.contains(cls)) return c;
  return null;
}

/** 单元格的可编辑节点：普通单元格是 td 本身；含嵌套表的单元格是上方 .g-text */
function editableOf(td) {
  return td?.classList?.contains("g-td-sub") ? firstChildWithClass(td, "g-text") : td;
}

const cellEditableText = (el) => String(el?.innerText ?? "").replace(/\n+$/, "").replace(/\u00a0/g, " ");

function tableRows(table) {
  return Array.from(table?.tBodies?.[0]?.rows || []);
}

function directColgroup(table) {
  for (const c of table?.children || []) if (c.tagName === "COLGROUP") return c;
  return null;
}

function directCols(table) {
  return Array.from(directColgroup(table)?.children || []);
}

function findTableByPath(host, path) {
  const want = String(path || "");
  for (const t of host.querySelectorAll("table.b-grid")) {
    if ((t.dataset.path || "") === want) return t;
  }
  return null;
}

/** 把焦点放到指定层级的单元格（path 为空 = 根表）；返回是否成功 */
export function focusGridCell(host, path, r, c, toEnd = true) {
  const t = findTableByPath(host, path);
  const tr = tableRows(t)[r];
  const td = tr?.cells?.[c];
  const ed = editableOf(td);
  if (!ed) return false;
  ed.focus();
  try {
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(!toEnd);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  } catch {}
  td.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
}

/* 行数变化后撑开纸张高度（与 blocks.js 的 growSheet 同效，避免循环依赖） */
function ensureSheetHeight() {
  const sheet = document.querySelector("#sheet");
  const box = document.querySelector("#blocks");
  if (!sheet || !box) return;
  let bottom = 0;
  for (const el of box.querySelectorAll(".block")) {
    bottom = Math.max(bottom, box.offsetTop + el.offsetTop + el.offsetHeight);
  }
  const padB = parseFloat(getComputedStyle(sheet).paddingBottom) || 0;
  const base = window.innerHeight - 76;
  sheet.style.minHeight = `${Math.max(base, bottom + padB + 40)}px`;
}

/* ---------------- 渲染 ---------------- */

const cellInnerHtml = (v) => esc(normDateText(isSubCell(v) ? v.text : v));

/** 递归生成表格 HTML：根表与子表共用同一套结构和样式类，用 data-path / data-depth 区分 */
function buildTableHtml(g, path, depth) {
  const colW = (c) => g.widths[c] || 0;
  const hasWidths = g.widths.some((x) => x > 0);
  const head = Array.from({ length: g.cols }, (_, c) => {
    const w = colW(c);
    return `<col${w ? ` style="width:${w}px"` : ""}>`;
  }).join("");
  const heights = g.heights || [];
  const body = g.rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const hdr = g.headerRow && r === 0 ? "hdr" : "";
          if (isSubCell(cell)) {
            const childPath = cellPathOf(path, r, c);
            return `<td class="${hdr ? `${hdr} ` : ""}g-td-sub" data-r="${r}" data-c="${c}"><div class="g-text" contenteditable="true" spellcheck="false" data-r="${r}" data-c="${c}">${cellInnerHtml(cell)}</div><div class="g-sub">${buildTableHtml(cell.table, childPath, depth + 1)}</div></td>`;
          }
          return `<td${hdr ? ` class="${hdr}"` : ""} contenteditable="true" spellcheck="false" data-r="${r}" data-c="${c}">${cellInnerHtml(cell)}</td>`;
        })
        .join("");
      const h = heights[r] || 0;
      return `<tr${h ? ` style="height:${h}px"` : ""}>${cells}</tr>`;
    })
    .join("");
  const minW = Math.min(g.cols * (depth ? 52 : 92), 2400);
  const sumW = hasWidths ? g.widths.reduce((a, w) => a + (w || 0), 0) : 0;
  const cls = ["b-grid", depth ? "sub-grid" : "", hasWidths ? "fixed-cols" : "", g.pad === "s" ? "pad-s" : ""].filter(Boolean).join(" ");
  const style = hasWidths && sumW ? `width:${sumW}px;min-width:0` : `min-width:${minW}px`;
  return `<table class="${cls}" data-path="${esc(path)}" data-depth="${depth}" style="${style}"><colgroup>${head}</colgroup><tbody>${body}</tbody></table>`;
}

export function renderGridBlock(b, host) {
  normalizeGrid(b);

  host.innerHTML = `
    <div class="grid-wrap">${buildTableHtml(b, "", 0)}</div>
    <div class="grid-bar">
      <button class="grid-btn" data-g="add-row" title="在当前层表格末尾新增一行">${icon("plus")}<span>行</span></button>
      <button class="grid-btn" data-g="add-col" title="在当前层表格右侧新增一列">${icon("plus")}<span>列</span></button>
      <button class="grid-btn" data-g="del-row" title="删除当前层表格最后一行">−<span>行</span></button>
      <button class="grid-btn" data-g="del-col" title="删除当前层表格最后一列">−<span>列</span></button>
      <button class="grid-btn" data-g="nest" title="在选中的单元格里插入嵌套表格（像 OneNote 一样，最多 3 层）">⊞<span>嵌套表格</span></button>
      <button class="grid-btn" data-g="unnest" title="移除选中单元格里的嵌套表格（保留外层文字）">移除嵌套</button>
      <span class="grow"></span>
      <span class="grid-tip">拖单元格边框调列宽 / 行高，双击边框恢复；选中单元格可插嵌套表格</span>
      <button class="grid-btn" data-g="to-preview" title="把在线表格转回只读预览表格（Ctrl+Z 可撤销）">转回预览</button>
      <button class="grid-btn" data-g="reset-size" title="清除当前层自定义列宽与行高，恢复自动等分">重置尺寸</button>
      <button class="grid-btn ${b.headerRow ? "is-on" : ""}" data-g="header" title="当前层首行加粗并加底色">首行标题</button>
      <button class="grid-btn ${b.pad === "s" ? "is-on" : ""}" data-g="pad" title="切换紧凑 / 宽松行距">紧凑</button>
    </div>`;

  const rootTable = host.querySelector(".grid-wrap > table.b-grid");
  if (!rootTable) return;

  /** 最近获得焦点的单元格（点底部按钮会失焦，靠它记住「当前层 / 当前格」） */
  let lastCell = null;

  /** 从事件目标解析出（可能是嵌套层里的）单元格上下文 */
  const ctxAt = (target) => {
    const td = target?.closest?.("td[data-r]");
    if (!td || !rootTable.contains(td)) return null;
    const owner = td.closest("table.b-grid");
    if (!owner) return null;
    const path = owner.dataset.path || "";
    const { grid, depth } = gridAtPath(b, path);
    const r = +td.dataset.r, c = +td.dataset.c;
    if (!grid.rows?.[r]) return null;
    return { td, table: owner, path, grid, depth, r, c, editable: editableOf(td) };
  };

  /** 根据 lastCell 重新解析当前上下文（点击底部栏按钮时用） */
  const lastCtx = () => {
    if (!lastCell) return null;
    const t = findTableByPath(host, lastCell.path);
    if (!t) return null;
    const { grid, depth } = gridAtPath(b, lastCell.path);
    if (!grid.rows?.[lastCell.r]) return null;
    return { path: lastCell.path, table: t, grid, depth, r: lastCell.r, c: lastCell.c };
  };

  /* --- 调整列宽 / 行高：拖任意单元格右边框 / 下边框（像 Excel 一样），双击边框恢复自动 --- */
  const ZOOM = () => (Number(S.zoom) > 0.1 ? Number(S.zoom) : 1);
  const EDGE = 6;
  let guide = null;
  let hoverTd = null;
  let drag = null;
  let lastBorder = { key: "", t: 0 };

  const clearHoverCursor = () => {
    if (hoverTd) { hoverTd.style.cursor = ""; hoverTd = null; }
  };
  const hideHover = () => {
    if (drag) return;
    clearHoverCursor();
    if (guide) { guide.remove(); guide = null; }
  };
  const showGuide = (type, pos, a, b2) => {
    if (!guide) {
      guide = document.createElement("div");
      guide.className = "grid-guide";
      document.body.appendChild(guide);
    }
    guide.style.display = "block";
    if (type === "col") {
      guide.style.left = `${Math.round(pos) - 1}px`;
      guide.style.top = `${Math.round(a)}px`;
      guide.style.width = "2px";
      guide.style.height = `${Math.max(0, Math.round(b2 - a))}px`;
    } else {
      guide.style.left = `${Math.round(a)}px`;
      guide.style.top = `${Math.round(pos) - 1}px`;
      guide.style.height = "2px";
      guide.style.width = `${Math.max(0, Math.round(b2 - a))}px`;
    }
  };

  /** 命中单元格边框：拖 col 改列宽，拖 row 改行高；返回 {type,index,td,rc,table} 或 null */
  const borderAt = (e) => {
    if (!rootTable.isConnected) return null;
    const td = e.target?.closest?.("td[data-r]");
    if (!td || !rootTable.contains(td)) return null;
    const owner = td.closest("table.b-grid");
    if (!owner) return null;
    const rc = td.getBoundingClientRect();
    if (!rc.width || !rc.height) return null;
    const r = +td.dataset.r, c = +td.dataset.c;
    const cands = [];
    if (rc.right - e.clientX >= -1 && rc.right - e.clientX <= EDGE) cands.push({ type: "col", index: c, dist: Math.abs(rc.right - e.clientX) });
    else if (e.clientX - rc.left >= -1 && e.clientX - rc.left <= EDGE && c > 0) cands.push({ type: "col", index: c - 1, dist: Math.abs(e.clientX - rc.left) });
    if (rc.bottom - e.clientY >= -1 && rc.bottom - e.clientY <= EDGE) cands.push({ type: "row", index: r, dist: Math.abs(rc.bottom - e.clientY) });
    else if (e.clientY - rc.top >= -1 && e.clientY - rc.top <= EDGE && r > 0) cands.push({ type: "row", index: r - 1, dist: Math.abs(e.clientY - rc.top) });
    if (!cands.length) return null;
    cands.sort((a, b2) => a.dist - b2.dist);
    return { ...cands[0], td, rc, table: owner };
  };

  const hoverGuide = (hit) => {
    const tRect = hit.table.getBoundingClientRect();
    if (hit.type === "col") {
      const x = hit.index === +hit.td.dataset.c ? hit.rc.right : hit.rc.left;
      showGuide("col", x, tRect.top, tRect.bottom);
    } else {
      const y = hit.index === +hit.td.dataset.r ? hit.rc.bottom : hit.rc.top;
      showGuide("row", y, tRect.left, tRect.right);
    }
  };

  rootTable.addEventListener("pointermove", (e) => {
    if (drag) return;
    const hit = borderAt(e);
    if (!hit) { hideHover(); return; }
    clearHoverCursor();
    hoverTd = hit.td;
    hoverTd.style.cursor = hit.type === "col" ? "col-resize" : "row-resize";
    hoverGuide(hit);
  });
  rootTable.addEventListener("pointerleave", () => { if (!drag) hideHover(); });

  const ensureWidthsArr = (g, table) => {
    if (Array.isArray(g.widths) && g.widths.length === g.cols && g.widths.every((w) => Number(w) > 0)) return;
    const tds = Array.from(tableRows(table)[0]?.cells || []);
    g.widths = Array.from({ length: g.cols }, (_, i) =>
      Math.max(32, Math.round(Number(g.widths?.[i]) || tds[i]?.getBoundingClientRect().width || 110)));
  };
  const applyWidths = (g, table) => {
    const colEls = directCols(table);
    g.widths.forEach((w, i) => { if (colEls[i]) colEls[i].style.width = `${w}px`; });
    const total = g.widths.reduce((a, v) => a + (Number(v) || 0), 0);
    table.classList.add("fixed-cols");
    table.style.width = `${total}px`;
    table.style.minWidth = "0";
  };

  rootTable.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const hit = borderAt(e);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    const hitTable = hit.table;
    const path = hitTable.dataset.path || "";
    const { grid: g } = gridAtPath(b, path);
    const key = `${path}:${hit.type}:${hit.index}`;
    const now = Date.now();
    // 连续两次按在同一条边框 = 双击：恢复自动（列 → 自动列宽；行 → 该行自动行高）
    if (lastBorder.key === key && now - lastBorder.t < 420) {
      lastBorder = { key: "", t: 0 };
      pushUndo();
      if (hit.type === "col") g.widths = [];
      else {
        g.heights = Array.from({ length: g.rows.length }, (_, i) => Number(g.heights?.[i]) || 0);
        g.heights[hit.index] = 0;
      }
      markDirty();
      hideHover();
      rerender(lastCell ? { ...lastCell } : undefined);
      return;
    }
    lastBorder = { key, t: now };
    clearHoverCursor();
    hoverGuide(hit);
    hitTable.classList.add("grid-resizing");
    const trs = tableRows(hitTable);
    const tr = hit.type === "row" ? trs[hit.index] : null;
    drag = {
      type: hit.type,
      index: hit.index,
      path,
      grid: g,
      table: hitTable,
      tr,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      startW: 0,
      startH: 0,
    };
    const onMove = (ev) => {
      if (!drag) return;
      const k = ZOOM();
      if (!drag.moved) {
        const delta = drag.type === "col" ? ev.clientX - drag.startX : ev.clientY - drag.startY;
        if (Math.abs(delta) < 2) return;
        drag.moved = true;
        pushUndo();
        if (drag.type === "col") {
          ensureWidthsArr(drag.grid, drag.table);
          applyWidths(drag.grid, drag.table);
          drag.startW = drag.grid.widths[drag.index] || 110;
        } else {
          if (!drag.tr) return;
          drag.grid.heights = Array.from({ length: drag.grid.rows.length }, (_, i) => Number(drag.grid.heights?.[i]) || 0);
          drag.startH = drag.grid.heights[drag.index] || Math.round(drag.tr.getBoundingClientRect().height);
          drag.grid.heights[drag.index] = drag.startH;
        }
      }
      if (drag.type === "col") {
        const dx = (ev.clientX - drag.startX) / k;
        const w = Math.max(40, Math.min(900, Math.round(drag.startW + dx)));
        drag.grid.widths[drag.index] = w;
        const colEls = directCols(drag.table);
        if (colEls[drag.index]) colEls[drag.index].style.width = `${w}px`;
        const total = drag.grid.widths.reduce((a, v) => a + (Number(v) || 0), 0);
        drag.table.style.width = `${total}px`;
        const tRect = drag.table.getBoundingClientRect();
        const td = tableRows(drag.table)[0]?.cells?.[drag.index];
        const x = td ? td.getBoundingClientRect().right : ev.clientX;
        showGuide("col", x, tRect.top, tRect.bottom);
      } else {
        const dy = (ev.clientY - drag.startY) / k;
        const h = Math.max(24, Math.min(500, Math.round(drag.startH + dy)));
        drag.grid.heights[drag.index] = h;
        drag.tr.style.height = `${h}px`;
        const tRect = drag.table.getBoundingClientRect();
        const rr = drag.tr.getBoundingClientRect();
        showGuide("row", rr.bottom, tRect.left, tRect.right);
      }
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      const dt = drag?.table;
      if (dt) dt.classList.remove("grid-resizing");
      const moved = !!drag?.moved;
      drag = null;
      hideHover();
      if (moved) {
        markDirty();
        setTimeout(ensureSheetHeight, 0);
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("pointercancel", onUp);
  }, true);

  /* --- 输入：打字前压一帧撤销（连续输入按停顿分组），输入后写回对应层的数据 --- */
  rootTable.addEventListener("beforeinput", (e) => {
    const ctx = ctxAt(e.target);
    if (!ctx) return;
    if (e.inputType && /^history(Undo|Redo)$/.test(e.inputType)) return;
    pushUndoGrouped(`grid:${b.id}:${ctx.path}:${ctx.r}:${ctx.c}`);
  });

  const writeCellFromDom = (ctx) => {
    if (!ctx) return;
    const txt = cellEditableText(ctx.editable);
    const cur = ctx.grid.rows[ctx.r]?.[ctx.c];
    if (cur === undefined) return;
    if (isSubCell(cur)) cur.text = txt;
    else ctx.grid.rows[ctx.r][ctx.c] = txt;
    markDirty();
  };

  rootTable.addEventListener("input", (e) => {
    const ctx = ctxAt(e.target);
    if (!ctx) return;
    writeCellFromDom(ctx);
  });

  /* --- 键盘：Tab / Enter 在「当前层」表格里跳格与自动加行 --- */
  rootTable.addEventListener("keydown", (e) => {
    // 中文输入法正在选词时，回车/空格是确认候选，不能当成跳格
    if (e.isComposing || e.keyCode === 229) return;
    const ctx = ctxAt(e.target);
    if (!ctx) return;
    const g = ctx.grid;
    const { r, c, path } = ctx;

    if (e.key === "Tab") {
      e.preventDefault();
      let nr = r, nc = c + (e.shiftKey ? -1 : 1);
      if (!e.shiftKey && nc >= g.cols) { nc = 0; nr = r + 1; }
      if (e.shiftKey && nc < 0) { nc = g.cols - 1; nr = r - 1; }
      if (nr >= g.rows.length) {
        if (g.rows.length >= MAX_ROWS) return;
        gridInsertRow(g, g.rows.length);
        rerender({ path, r: nr, c: nc });
        return;
      }
      if (nr < 0) return;
      focusGridCell(host, path, nr, nc, false);
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        try { document.execCommand("insertLineBreak"); } catch {}
        writeCellFromDom(ctx);
        return;
      }
      if (r + 1 >= g.rows.length) {
        if (g.rows.length >= MAX_ROWS) return;
        gridInsertRow(g, g.rows.length);
        rerender({ path, r: r + 1, c });
        return;
      }
      focusGridCell(host, path, r + 1, c, false);
      return;
    }

    if (e.key === "Escape") { e.preventDefault(); ctx.editable.blur(); }
  });

  /* --- 粘贴：支持从 Excel / WPS 复制一片区域过来（写进当前层表格） --- */
  rootTable.addEventListener("paste", (e) => {
    const ctx = ctxAt(e.target);
    if (!ctx) return;
    const g = ctx.grid;
    const text = (e.clipboardData || window.clipboardData)?.getData("text/plain") || "";
    // 单格粘贴（含图片、富文本）交给浏览器原样处理，允许文字 / 表格 / 图片混排
    if (!/[\t\n]/.test(text)) return;
    e.preventDefault();
    pushUndo();
    const r0 = ctx.r, c0 = ctx.c;
    const block = text.replace(/\r/g, "").replace(/\n$/, "").split("\n").map((line) => line.split("\t"));
    const needRows = r0 + block.length;
    const needCols = c0 + Math.max(...block.map((x) => x.length));
    while (g.rows.length < Math.min(needRows, MAX_ROWS)) g.rows.push(Array.from({ length: g.cols }, () => ""));
    while (g.cols < Math.min(needCols, MAX_COLS)) {
      for (const row of g.rows) row.push("");
      g.cols += 1;
    }
    block.forEach((line, dr) => {
      const r = r0 + dr;
      if (r >= g.rows.length) return;
      line.forEach((val, dc) => {
        const c = c0 + dc;
        if (c >= g.cols) return;
        g.rows[r][c] = val.replace(/\u00a0/g, " ");
      });
    });
    markDirty();
    rerender({ path: ctx.path, r: r0, c: c0 });
    toast(`已粘贴 ${block.length} 行 × ${Math.max(...block.map((x) => x.length))} 列`, "ok");
  });

  /* --- 单元格聚焦时高亮「当前层」的行列，并记住当前格 --- */
  rootTable.addEventListener("focusin", (e) => {
    const ctx = ctxAt(e.target);
    if (!ctx) return;
    host.closest(".block")?.classList.remove("is-object");
    host.closest(".block")?.classList.add("is-editing");
    rootTable.querySelectorAll("td.hl, td.hl-head").forEach((x) => x.classList.remove("hl", "hl-head"));
    lastCell = { path: ctx.path, r: ctx.r, c: ctx.c };
    tableRows(ctx.table).forEach((tr) => {
      Array.from(tr.cells).forEach((td) => {
        if (+td.dataset.r === ctx.r) td.classList.add("hl");
        if (+td.dataset.c === ctx.c) td.classList.add("hl");
      });
    });
    ctx.td.classList.add("hl-head");
  });
  rootTable.addEventListener("focusout", () => {
    setTimeout(() => {
      if (rootTable.contains(document.activeElement)) return;
      rootTable.querySelectorAll("td.hl, td.hl-head").forEach((x) => x.classList.remove("hl", "hl-head"));
      host.closest(".block")?.classList.remove("is-editing");
    }, 0);
  });

  /* --- 底部工具条：操作「当前层」表格；nest / unnest 作用于当前单元格 --- */
  host.querySelectorAll("[data-g]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const act = btn.dataset.g;
      if (act === "to-preview") { convertGridToPreview(b); return; }
      const cur = lastCtx();

      if (act === "nest" || act === "unnest") {
        if (!cur) { toast("先在表格里点一个单元格", "err"); return; }
        const cell = cur.grid.rows[cur.r]?.[cur.c];
        if (act === "nest") {
          if (isSubCell(cell)) { toast("这个单元格里已经有嵌套表格了，可在里层继续嵌套", "err"); return; }
          if (cur.depth >= MAX_TABLE_DEPTH - 1) { toast(`最多嵌套 ${MAX_TABLE_DEPTH} 层表格`, "err"); return; }
          pushUndo();
          const childPath = cellPathOf(cur.path, cur.r, cur.c);
          cur.grid.rows[cur.r][cur.c] = { text: normText(cell), table: makeNestedGrid() };
          markDirty();
          rerender({ path: childPath, r: 0, c: 0 });
          toast("已插入嵌套表格：直接在里层单元格输入，底部按钮作用于当前层", "ok");
        } else {
          if (!isSubCell(cell)) { toast("当前单元格没有嵌套表格（要先点外层单元格的文字区）", "err"); return; }
          pushUndo();
          cur.grid.rows[cur.r][cur.c] = normText(cell.text);
          markDirty();
          rerender({ path: cur.path, r: cur.r, c: cur.c });
          toast("已移除嵌套表格（内层内容已删，可 Ctrl+Z 撤销）", "ok");
        }
        return;
      }

      const g = cur?.grid || b;
      const path = cur?.path || "";
      if (act === "add-row") {
        pushUndo();
        const at = gridInsertRow(g, g.rows.length);
        markDirty();
        rerender({ path, r: at, c: 0 });
      }
      if (act === "add-col") {
        pushUndo();
        gridInsertCol(g, g.cols);
        markDirty();
        rerender(cur ? { path, r: Math.min(cur.r, g.rows.length - 1), c: 0 } : undefined);
      }
      if (act === "del-row" && g.rows.length > 1) {
        pushUndo();
        gridDeleteRow(g, g.rows.length - 1);
        markDirty();
        rerender({ path, r: Math.max(0, g.rows.length - 1), c: Math.min(cur?.c ?? 0, g.cols - 1) });
      }
      if (act === "del-col" && g.cols > 1) {
        pushUndo();
        gridDeleteCol(g, g.cols - 1);
        markDirty();
        rerender({ path, r: Math.min(cur?.r ?? 0, g.rows.length - 1), c: Math.max(0, g.cols - 1) });
      }
      if (act === "header") {
        g.headerRow = !g.headerRow;
        markDirty();
        rerender(cur ? { path, r: cur.r, c: cur.c } : undefined);
      }
      if (act === "pad") {
        g.pad = g.pad === "s" ? "m" : "s";
        markDirty();
        rerender(cur ? { path, r: cur.r, c: cur.c } : undefined);
      }
      if (act === "reset-size") {
        pushUndo();
        g.widths = [];
        g.heights = [];
        markDirty();
        rerender(cur ? { path, r: cur.r, c: cur.c } : undefined);
      }
    });
  });

  /** 重绘（保留/指定焦点单元格；path 指向嵌套层，空 = 根表） */
  function rerender(focus = undefined) {
    const target = focus === undefined ? (lastCell ? { ...lastCell } : null) : focus;
    host.innerHTML = "";
    renderGridBlock(b, host);
    if (target) focusGridCell(host, target.path || "", target.r, target.c, true);
    setTimeout(ensureSheetHeight, 0);
  }
}

/* 供块菜单调用：在根表末尾加行/列后重绘整个画布 */
export function gridCommand(b, act) {
  if (act === "add-row") { pushUndo(); gridInsertRow(b, b.rows.length); return true; }
  if (act === "add-col") { pushUndo(); gridInsertCol(b, b.cols); return true; }
  if (act === "del-row") { pushUndo(); gridDeleteRow(b, b.rows.length - 1); return true; }
  if (act === "del-col") { pushUndo(); gridDeleteCol(b, b.cols - 1); return true; }
  return false;
}

export function gridToRows(b) {
  normalizeGrid(b);
  return b.rows;
}
