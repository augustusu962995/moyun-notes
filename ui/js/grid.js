/* 在线表格块：直接在页面上输入、增删行列、粘贴 Excel 数据
   与 table.js 的区别：table.js 是本地 Excel 文件的只读预览，这里是可编辑的空表 */

import { S, markDirty, pushUndo } from "./store.js";
import { esc, icon, toast } from "./util.js";

const MAX_ROWS = 300;
const MAX_COLS = 40;

export function makeGrid(rows = 3, cols = 3) {
  return {
    rows: Array.from({ length: rows }, () => Array.from({ length: cols }, () => "")),
    headerRow: true,
    widths: [],
  };
}

export function normalizeGrid(b) {
  if (!Array.isArray(b.rows) || !b.rows.length) b.rows = [["", ""], ["", ""]];
  b.rows = b.rows.map((r) => (Array.isArray(r) ? r.map((v) => (v == null ? "" : String(v))) : [String(r ?? "")]));
  const widest = Math.max(...b.rows.map((r) => r.length), 1);
  b.cols = Math.min(MAX_COLS, Math.max(b.cols || 0, widest));
  for (const r of b.rows) while (r.length < b.cols) r.push("");
  for (const r of b.rows) r.length = b.cols;
  b.headerRow = b.headerRow !== false;
  if (!Array.isArray(b.widths)) b.widths = [];
  if (!Array.isArray(b.heights)) b.heights = [];
  b.widths = b.widths.slice(0, b.cols).map((w) => Math.max(0, Math.round(Number(w) || 0)));
  b.heights = b.heights.slice(0, b.rows.length).map((h) => Math.max(0, Math.round(Number(h) || 0)));
  b.pad ||= "m";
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

const cellText = (td) => td.innerText.replace(/\n+$/, "").replace(/\u00a0/g, " ");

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

export function renderGridBlock(b, host) {
  normalizeGrid(b);

  const colW = (c) => b.widths[c] || 0;
  const hasWidths = b.widths.some((x) => x > 0);

  // 始终输出 colgroup：调整列宽时可由 JS 直接改 <col> 宽度，无需重建表格
  const head = Array.from({ length: b.cols }, (_, c) => {
    const w = colW(c);
    return `<col${w ? ` style="width:${w}px"` : ""}>`;
  }).join("");

  const heights = b.heights || [];
  const body = b.rows
    .map((row, r) => {
      const cells = row
        .map((v, c) => {
          const cls = b.headerRow && r === 0 ? "hdr" : "";
          // 首行右侧 → 列宽拖柄；首列底部 → 行高拖柄（拖边框即可调整）
          const colGrip = r === 0 ? `<span class="grid-col-grip" contenteditable="false" data-gcol="${c}" title="左右拖动调整列宽，双击恢复自动列宽"></span>` : "";
          const rowGrip = c === 0 ? `<span class="grid-row-grip" contenteditable="false" data-grow="${r}" title="上下拖动调整行高，双击恢复自动行高"></span>` : "";
          return `<td class="${cls}" contenteditable="true" data-r="${r}" data-c="${c}" spellcheck="false">${esc(v)}${colGrip}${rowGrip}</td>`;
        })
        .join("");
      const h = heights[r] || 0;
      return `<tr${h ? ` style="height:${h}px"` : ""}>${cells}</tr>`;
    })
    .join("");

  // 默认等分列宽（像 OneNote 那样，长文本换行而不是把表格撑宽）；
  // 列数多时给表格一个最小宽度，超出块宽就横向滚动。
  const minW = Math.min(b.cols * 92, 2400);
  const sumW = hasWidths ? b.widths.reduce((a, w) => a + (w || 0), 0) : 0;

  host.innerHTML = `
    <div class="grid-wrap">
      <table class="b-grid ${hasWidths ? "fixed-cols" : ""} ${b.pad === "s" ? "pad-s" : ""}" style="${hasWidths && sumW ? `width:${sumW}px;min-width:0` : `min-width:${minW}px`}"><colgroup>${head}</colgroup><tbody>${body}</tbody></table>
    </div>
    <div class="grid-bar">
      <button class="grid-btn" data-g="add-row" title="在末尾新增一行">${icon("plus")}<span>行</span></button>
      <button class="grid-btn" data-g="add-col" title="在右侧新增一列">${icon("plus")}<span>列</span></button>
      <button class="grid-btn" data-g="del-row" title="删除最后一行">−<span>行</span></button>
      <button class="grid-btn" data-g="del-col" title="删除最后一列">−<span>列</span></button>
      <span class="grow"></span>
      <button class="grid-btn" data-g="reset-size" title="清除自定义列宽与行高，恢复自动等分">重置尺寸</button>
      <button class="grid-btn ${b.headerRow ? "is-on" : ""}" data-g="header" title="首行加粗并加底色">首行标题</button>
      <button class="grid-btn ${b.pad === "s" ? "is-on" : ""}" data-g="pad" title="切换紧凑 / 宽松行距">紧凑</button>
    </div>`;

  const table = host.querySelector(".b-grid");

  const focusCell = (r, c, toEnd) => {
    // 每次从 host 实时取表，避免重建后仍操作已被替换的旧 DOM
    const tb = host.querySelector(".b-grid");
    const cell = tb?.querySelector(`td[data-r="${r}"][data-c="${c}"]`);
    if (!cell) return false;
    cell.focus();
    try {
      const range = document.createRange();
      range.selectNodeContents(cell);
      range.collapse(!toEnd);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch {}
    cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    return true;
  };

  const curCell = () => {
    const td = document.activeElement?.closest?.("td[data-r]");
    return td && table.contains(td) ? { r: +td.dataset.r, c: +td.dataset.c } : null;
  };

  /* --- 调整列宽 / 行高：拖动首行右边缘 / 首列底边缘（斜线小点） --- */
  const zoomK = () => (Number(S.zoom) > 0.1 ? Number(S.zoom) : 1);
  const ensureColWidths = () => {
    if (!Array.isArray(b.widths)) b.widths = [];
    if (b.widths.length === b.cols && b.widths.every((w) => w > 0)) return;
    const firstRow = table.querySelector("tbody tr");
    const tds = firstRow ? [...firstRow.children] : [];
    b.widths = Array.from({ length: b.cols }, (_, i) =>
      Math.max(32, Math.round(b.widths[i] || tds[i]?.getBoundingClientRect().width || 110)));
  };
  table.querySelectorAll(".grid-col-grip").forEach((grip) => {
    const c = Number(grip.dataset.gcol);
    let drag = null;
    const onMove = (ev) => {
      if (!drag) return;
      const dx = (ev.clientX - drag.x) / zoomK();
      const w = Math.max(40, Math.min(900, Math.round(drag.startW + dx)));
      b.widths[c] = w;
      const cols = table.querySelectorAll("colgroup col");
      if (cols[c]) cols[c].style.width = `${w}px`;
      const total = b.widths.reduce((a, v) => a + (v || 0), 0);
      if (total) table.style.width = `${total}px`;
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      if (drag) {
        grip.classList.remove("is-drag");
        drag = null;
        markDirty();
      }
    };
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      pushUndo();
      ensureColWidths();
      const cols = table.querySelectorAll("colgroup col");
      b.widths.forEach((w, i) => { if (cols[i]) cols[i].style.width = `${w}px`; });
      table.classList.add("fixed-cols");
      table.style.width = `${b.widths.reduce((a, v) => a + (v || 0), 0)}px`;
      table.style.minWidth = "0";
      drag = { x: e.clientX, startW: b.widths[c] || 110 };
      grip.classList.add("is-drag");
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    });
    grip.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      pushUndo();
      b.widths = [];
      markDirty();
      rerender();
    });
  });
  table.querySelectorAll(".grid-row-grip").forEach((grip) => {
    const r = Number(grip.dataset.grow);
    let drag = null;
    const trOf = () => table.querySelectorAll("tbody tr")[r];
    const onMove = (ev) => {
      if (!drag) return;
      const dy = (ev.clientY - drag.y) / zoomK();
      const h = Math.max(24, Math.min(500, Math.round(drag.startH + dy)));
      if (!Array.isArray(b.heights)) b.heights = [];
      b.heights[r] = h;
      const tr = trOf();
      if (tr) tr.style.height = `${h}px`;
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      if (drag) {
        grip.classList.remove("is-drag");
        drag = null;
        markDirty();
      }
    };
    grip.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      pushUndo();
      const tr = trOf();
      if (!tr) return;
      if (!Array.isArray(b.heights)) b.heights = [];
      const curH = b.heights[r] || Math.round(tr.getBoundingClientRect().height);
      b.heights[r] = curH;
      drag = { y: e.clientY, startH: curH };
      grip.classList.add("is-drag");
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    });
    grip.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      pushUndo();
      if (Array.isArray(b.heights)) b.heights[r] = 0;
      markDirty();
      rerender();
    });
  });

  /* --- 输入：同步回数据 --- */
  table.addEventListener("input", (e) => {
    const td = e.target.closest("td[data-r]");
    if (!td) return;
    const r = +td.dataset.r, c = +td.dataset.c;
    b.rows[r][c] = cellText(td);
    markDirty();
  });

  /* --- 键盘：Tab / Enter / 删除空行 --- */
  table.addEventListener("keydown", (e) => {
    // 中文输入法正在选词时，回车/空格是确认候选，不能当成跳格
    if (e.isComposing || e.keyCode === 229) return;
    const td = e.target.closest("td[data-r]");
    if (!td) return;
    const r = +td.dataset.r, c = +td.dataset.c;

    if (e.key === "Tab") {
      e.preventDefault();
      let nr = r, nc = c + (e.shiftKey ? -1 : 1);
      if (!e.shiftKey && nc >= b.cols) { nc = 0; nr = r + 1; }
      if (e.shiftKey && nc < 0) { nc = b.cols - 1; nr = r - 1; }
      if (nr >= b.rows.length) {
        if (b.rows.length >= MAX_ROWS) return;
        gridInsertRow(b, b.rows.length);
        rerender();
        setTimeout(() => focusCell(nr, nc, false), 0);
        return;
      }
      if (nr < 0) return;
      focusCell(nr, nc, false);
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) {
        document.execCommand("insertLineBreak");
        b.rows[r][c] = cellText(td);
        markDirty();
        return;
      }
      if (r + 1 >= b.rows.length) {
        if (b.rows.length >= MAX_ROWS) return;
        gridInsertRow(b, b.rows.length);
        rerender();
        setTimeout(() => focusCell(r + 1, c, false), 0);
        return;
      }
      focusCell(r + 1, c, false);
      return;
    }

    if (e.key === "Escape") { e.preventDefault(); td.blur(); }
  });

  /* --- 粘贴：支持从 Excel / WPS 复制一片区域过来 --- */
  table.addEventListener("paste", (e) => {
    const td = e.target.closest("td[data-r]");
    if (!td) return;
    const text = (e.clipboardData || window.clipboardData)?.getData("text/plain") || "";
    // 单格粘贴（含图片、富文本）交给浏览器原样处理，允许文字 / 表格 / 图片混排
    if (!/[\t\n]/.test(text)) return;
    e.preventDefault();
    pushUndo();
    const r0 = +td.dataset.r, c0 = +td.dataset.c;
    const grid = text.replace(/\r/g, "").replace(/\n$/, "").split("\n").map((line) => line.split("\t"));
    const needRows = r0 + grid.length;
    const needCols = c0 + Math.max(...grid.map((g) => g.length));
    while (b.rows.length < Math.min(needRows, MAX_ROWS)) b.rows.push(Array.from({ length: b.cols }, () => ""));
    while (b.cols < Math.min(needCols, MAX_COLS)) {
      for (const row of b.rows) row.push("");
      b.cols += 1;
    }
    grid.forEach((line, dr) => {
      const r = r0 + dr;
      if (r >= b.rows.length) return;
      line.forEach((val, dc) => {
        const c = c0 + dc;
        if (c >= b.cols) return;
        b.rows[r][c] = val.replace(/\u00a0/g, " ");
      });
    });
    markDirty();
    rerender();
    toast(`已粘贴 ${grid.length} 行 × ${Math.max(...grid.map((g) => g.length))} 列`, "ok");
  });

  /* --- 单元格聚焦时高亮行列，便于看对齐 --- */
  table.addEventListener("focusin", (e) => {
    const td = e.target.closest("td[data-r]");
    if (!td) return;
    host.closest(".block")?.classList.remove("is-object");
    host.closest(".block")?.classList.add("is-editing");
    table.querySelectorAll("td.hl, td.hl-head").forEach((x) => x.classList.remove("hl", "hl-head"));
    const r = +td.dataset.r, c = +td.dataset.c;
    table.querySelectorAll(`td[data-r="${r}"]`).forEach((x) => x.classList.add("hl"));
    table.querySelectorAll(`td[data-c="${c}"]`).forEach((x) => x.classList.add("hl"));
    td.classList.add("hl-head");
  });
  table.addEventListener("focusout", () => {
    setTimeout(() => {
      if (table.contains(document.activeElement)) return;
      table.querySelectorAll("td.hl, td.hl-head").forEach((x) => x.classList.remove("hl", "hl-head"));
      host.closest(".block")?.classList.remove("is-editing");
    }, 0);
  });

  /* --- 底部工具条 --- */
  host.querySelectorAll("[data-g]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const act = btn.dataset.g;
      const cur = curCell();
      if (act === "add-row") {
        pushUndo();
        const at = gridInsertRow(b, b.rows.length);
        rerender();
        setTimeout(() => focusCell(at, 0, false), 0);
      }
      if (act === "add-col") {
        pushUndo();
        gridInsertCol(b, b.cols);
        rerender();
      }
      if (act === "del-row") {
        pushUndo();
        gridDeleteRow(b, b.rows.length - 1);
        rerender();
      }
      if (act === "del-col") {
        pushUndo();
        gridDeleteCol(b, b.cols - 1);
        rerender();
      }
      if (act === "header") {
        b.headerRow = !b.headerRow;
        markDirty();
        rerender();
      }
      if (act === "pad") {
        b.pad = b.pad === "s" ? "m" : "s";
        markDirty();
        rerender();
      }
      if (act === "reset-size") {
        pushUndo();
        b.widths = [];
        b.heights = [];
        markDirty();
        rerender();
      }
    });
  });

  function rerender() {
    const focused = curCell();
    renderGridBlock(b, host);
    if (focused) {
      const td = host.querySelector(`td[data-r="${focused.r}"][data-c="${focused.c}"]`);
      td?.focus();
    }
    setTimeout(ensureSheetHeight, 0);
  }
}

/* 供块菜单调用：在末尾加行/列后重绘整个画布 */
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
