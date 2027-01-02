/* 表格块：Excel/CSV 内容的页面内预览、编辑、公式、图表 */

import { S, currentPage, markDirty, pushUndo, saveNow } from "./store.js";
import { $, $$, icon, esc, clamp, toast, showMenu, promptModal, normDateText } from "./util.js";
import * as api from "./api.js";
import { addBlock, renderCanvas, assetUrl } from "./blocks.js";
import { saveEditedAsset, startWatch, stopWatch, isWatching, resolveOpenPath } from "./external.js";

const selMap = new Map(); // blockId -> {r1,c1,r2,c2}
const pager = new Map(); // blockId -> page index
const PAGE_SIZE = 200;

export function tableSelectedRange(b) {
  return selMap.get(b.id) || null;
}

const cols = (n) => Array.from({ length: n }, (_, i) => i);
const colName = (i) => {
  let s = "";
  let n = i;
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
};
const colIndex = (name) => {
  let n = 0;
  for (const ch of name) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
const parseRef = (ref) => {
  const m = /^([A-Z]+)(\d+)$/.exec(ref.toUpperCase());
  return m ? { r: Number(m[2]) - 1, c: colIndex(m[1]) } : null;
};

/* ---------------- 单元格存取（兼容纯字符串与带样式的对象） ---------------- */

export function cellOf(sheet, r, c) {
  const x = sheet.rows?.[r]?.[c];
  if (x == null) return { v: "", s: 0 };
  return typeof x === "string" ? { v: x, s: 0 } : x;
}

export const cellText = (sheet, r, c) => cellOf(sheet, r, c).v ?? "";

function setCellText(sheet, r, c, v) {
  sheet.rows[r] ||= [];
  const cur = sheet.rows[r][c];
  if (cur && typeof cur === "object") cur.v = v;
  else sheet.rows[r][c] = v;
}

function cellCss(st, val) {
  if (!st) return "";
  const p = [];
  if (st.bg) p.push(`background:${st.bg}`);
  if (st.color) p.push(`color:${st.color}`);
  if (st.bold) p.push("font-weight:700");
  if (st.italic) p.push("font-style:italic");
  if (st.size) p.push(`font-size:${st.size}px`);
  const deco = [];
  if (st.underline) deco.push("underline");
  if (st.strike) deco.push("line-through");
  if (deco.length) p.push(`text-decoration:${deco.join(" ")}`);
  if (st.align) p.push(`text-align:${st.align}`);
  else if (/^-?[\d,]+(\.\d+)?%?$/.test(String(val).trim())) p.push("text-align:right");
  if (st.valign) p.push(`vertical-align:${st.valign}`);
  if (st.wrap) p.push("white-space:normal;word-break:break-word");
  if (st.border) p.push("border-color:var(--line-strong)");
  return p.join(";");
}

/* ---------------- 导入表格 → 在线表格（OneNote 式可编辑 / 可嵌套） ---------------- */

/** 把只读表格块（Excel / CSV / OneNote 导入）的每个工作表转成一个在线表格（grid）块。
 *  纯函数：只读 b，不修改页面；返回 { grids, skipped: [{ name, reason }] }。
 *  在线表格上限 300 行 × 40 列，超过的工作表跳过并说明原因，避免静默截断丢数据。 */
export function tableToGrids(b, seed = Date.now()) {
  const sheets = Array.isArray(b?.sheets) ? b.sheets : [];
  const grids = [];
  const skipped = [];
  const x = Math.max(0, Math.round(Number(b?.x) || 0));
  let y = Math.max(0, Math.round(Number(b?.y) || 0));
  const w = Math.max(360, Math.min(980, Number(b?.w) || 720));
  sheets.forEach((sheet, si) => {
    const name = String(sheet?.name || `Sheet${si + 1}`);
    const src = Array.isArray(sheet?.rows) ? sheet.rows : [];
    const nCols = Math.max(Number(sheet?.cols) || 0, ...src.map((r) => (Array.isArray(r) ? r.length : 0)), 0);
    if (!src.length || nCols < 1) { skipped.push({ name, reason: "空表" }); return; }
    // 先在源表的行列范围上算出显示值（公式按单元格引用求值，裁剪尾部不影响）
    let lastR = src.length - 1;
    const cellRows = [];
    for (let r = 0; r < src.length; r++) {
      const row = [];
      for (let c = 0; c < nCols; c++) row.push(cellDisplayOf(sheet, b, r, c) ?? "");
      cellRows.push(row);
    }
    const rowEmpty = (row) => row.every((v) => !String(v ?? "").trim());
    while (lastR > 0 && rowEmpty(cellRows[lastR])) lastR--;
    let lastC = nCols - 1;
    const colEmpty = (c) => cellRows.every((row) => !String(row[c] ?? "").trim());
    while (lastC > 0 && colEmpty(lastC)) lastC--;
    const rows = cellRows.slice(0, lastR + 1).map((row) => row.slice(0, lastC + 1));
    const cols = lastC + 1;
    if (rows.length > 300 || cols > 40) {
      skipped.push({ name, reason: `${rows.length} 行 × ${cols} 列超出上限（300 行 × 40 列）` });
      return;
    }
    if (rows.every(rowEmpty)) { skipped.push({ name, reason: "空表" }); return; }
    grids.push({
      id: `b_g${seed.toString(36)}${si.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      type: "grid", x, y, w,
      rows, cols, headerRow: b.headerRow !== false,
      widths: [], heights: [], pad: "m",
    });
    y += Math.max(120, rows.length * 36 + 66) + 12;
  });
  return { grids, skipped };
}

/** 把当前页面里这张只读表格块替换为在线表格（可编辑、可嵌套）；可 Ctrl+Z 撤销 */
export function convertTableToOnline(b) {
  const page = currentPage();
  if (!page || !b) return null;
  const { grids, skipped } = tableToGrids(b);
  const skipNote = skipped.length ? `；${skipped.length} 个工作表未转换（${skipped.map((k) => `${k.name}：${k.reason}`).join("，")}）` : "";
  if (!grids.length) {
    toast(`这张表无法转为在线表格${skipNote}`, "err");
    return null;
  }
  pushUndo(page, "表格转为在线表格");
  const i = page.blocks.findIndex((x) => x.id === b.id);
  if (i < 0) return null;
  page.blocks.splice(i, 1, ...grids);
  S.selBlock = grids[0].id;
  markDirty();
  renderCanvas();
  try { document.querySelector(`.block[data-id="${grids[0].id}"]`)?.scrollIntoView({ block: "nearest" }); } catch {}
  toast(`已转为在线表格${grids.length > 1 ? `（${grids.length} 个工作表）` : ""}，可直接编辑、嵌套${skipNote}${skipped.length ? "" : "；Ctrl+Z 可撤销"}`, skipped.length ? "err" : "ok");
  return grids;
}

/* ---------------- 公式引擎 ---------------- */

function cellRaw(sheet, formulas, r, c) {
  const key = `${r}:${c}`;
  if (formulas[key]) return formulas[key];
  return cellText(sheet, r, c);
}

function cellNumber(sheet, formulas, r, c, seen = new Set()) {
  const key = `${r}:${c}`;
  if (seen.has(key)) return 0;
  const raw = cellRaw(sheet, formulas, r, c);
  if (typeof raw === "string" && raw.trim().startsWith("=")) {
    const next = new Set(seen);
    next.add(key);
    const v = evalFormula(raw, (rr, cc) => cellNumber(sheet, formulas, rr, cc, next));
    return typeof v === "number" ? v : Number(v) || 0;
  }
  const n = Number(String(raw).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}

export function evalFormula(expr, getCell) {
  const src = String(expr).replace(/^=/, "").trim();
  let i = 0;
  const isDigit = (ch) => ch >= "0" && ch <= "9";

  function exec(name, args) {
    const flat = (arr) => arr.flat(3).filter((v) => typeof v === "number" && Number.isFinite(v));
    switch (name.toUpperCase()) {
      case "SUM": return flat(args).reduce((a, b) => a + b, 0);
      case "AVERAGE": { const v = flat(args); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; }
      case "COUNT": return flat(args).length;
      case "MAX": { const v = flat(args); return v.length ? Math.max(...v) : 0; }
      case "MIN": { const v = flat(args); return v.length ? Math.min(...v) : 0; }
      case "ABS": return Math.abs(Number(args[0]) || 0);
      case "ROUND": { const p = Number(args[1]) || 0; const f = 10 ** p; return Math.round((Number(args[0]) || 0) * f) / f; }
      case "PRODUCT": return flat(args).reduce((a, b) => a * b, 1);
      default: return "#NAME";
    }
  }

  function rangeValues(a, b) {
    const A = parseRef(a), B = parseRef(b);
    if (!A || !B) return [0];
    const out = [];
    for (let r = Math.min(A.r, B.r); r <= Math.max(A.r, B.r); r++)
      for (let c = Math.min(A.c, B.c); c <= Math.max(A.c, B.c); c++) out.push(getCell(r, c));
    return out;
  }

  function parseExpr() {
    let v = parseTerm();
    while (true) {
      skip();
      if (src[i] === "+") { i++; const r = parseTerm(); v = Number(v) + Number(r); }
      else if (src[i] === "-") { i++; const r = parseTerm(); v = Number(v) - Number(r); }
      else if (src[i] === "&") { i++; const r = parseTerm(); v = String(v) + String(r); }
      else return v;
    }
  }
  function parseTerm() {
    let v = parseFactor();
    while (true) {
      skip();
      if (src[i] === "*") { i++; v = Number(v) * Number(parseFactor()); }
      else if (src[i] === "/") { i++; v = Number(v) / Number(parseFactor()); }
      else return v;
    }
  }
  function parseFactor() {
    skip();
    if (src[i] === "-") { i++; return -Number(parseFactor()); }
    if (src[i] === "(") { i++; const v = parseExpr(); skip(); if (src[i] === ")") i++; return v; }
    if (src[i] === '"') {
      i++;
      let s = "";
      while (i < src.length && src[i] !== '"') s += src[i++];
      i++;
      return s;
    }
    const func = /^([A-Za-z][A-Za-z0-9.]*)\s*\(/.exec(src.slice(i));
    if (func) {
      i += func[0].length;
      const args = [];
      skip();
      if (src[i] === ")") { i++; return exec(func[1], args); }
      while (i < src.length) {
        skip();
        const save = i;
        const ref = /^([A-Za-z]+\d+)\s*:\s*([A-Za-z]+\d+)/.exec(src.slice(i));
        if (ref) {
          i += ref[0].length;
          args.push(rangeValues(ref[1], ref[2]));
        } else {
          i = save;
          args.push(parseExpr());
        }
        skip();
        if (src[i] === ",") { i++; continue; }
        if (src[i] === ")") { i++; break; }
        break;
      }
      return exec(func[1], args);
    }
    const ref = /^([A-Za-z]+\d+)/.exec(src.slice(i));
    if (ref) {
      i += ref[0].length;
      const p = parseRef(ref[1]);
      return p ? getCell(p.r, p.c) : 0;
    }
    const num = /^-?\d+(\.\d+)?/.exec(src.slice(i));
    if (num) { i += num[0].length; return Number(num[0]); }
    i++;
    return 0;
  }
  function skip() { while (i < src.length && src[i] === " ") i++; }

  try {
    const v = parseExpr();
    return typeof v === "number" && !Number.isFinite(v) ? 0 : v;
  } catch {
    return "#ERR";
  }
}

export function cellDisplay(b, r, c) {
  return cellDisplayOf(b.sheets[b.active], b, r, c);
}

export function cellDisplayOf(sheet, b, r, c) {
  const raw = cellRaw(sheet, b.formulas || {}, r, c);
  if (typeof raw === "string" && raw.trim().startsWith("=")) {
    const v = evalFormula(raw, (rr, cc) => cellNumber(sheet, b.formulas || {}, rr, cc));
    if (typeof v === "number") {
      return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { maximumFractionDigits: 2 });
    }
    return String(v);
  }
  // 已导入的旧数据里日期可能是美式 3/24/25：显示时统一成 2025-03-24（新导入的由后端直接输出 ISO）
  return normDateText(raw);
}

/* ---------------- 渲染 ---------------- */

export function renderTableBlock(b, host) {
  b.sheets ||= [{ name: "Sheet1", rows: [[""]], cols: 1 }];
  b.active = clamp(b.active || 0, 0, b.sheets.length - 1);
  b.formulas ||= {};
  b.colW ||= {};
  b.density ||= "comfortable";
  b.headerRow = b.headerRow !== false;
  b.showRowNo = b.showRowNo !== false;

  // 预览只读：编辑一律走“用 Excel / WPS 打开”
  b.sheetMode ||= "single";
  const showAll = b.sheetMode === "all";
  const tabs = b.sheets
    .map((s2, i) => `<div class="tbl-tab ${i === b.active ? "is-on" : ""}" data-sheet="${i}">${esc(s2.name)}</div>`)
    .join("");

  const colW = (c) => b.colW[c] || b.sheets[b.active]?.widths?.[c] || 110;

  function buildSheet(idx) {
    const sh = b.sheets[idx] || { rows: [], cols: 0 };
    const rows = sh.rows || [];
    const nCols = Math.max(sh.cols || 0, ...rows.map((r) => r.length), 1);
    // Excel 里被隐藏（或筛选掉）的行列，预览必须同样不显示。索引保持原样，
    // 只在渲染时跳过，这样合并单元格 / 公式引用仍指向正确的源坐标。
    const hiddenRows = new Set(sh.hidden_rows || []);
    const hiddenCols = new Set(sh.hidden_cols || []);
    const visibleCols = cols(nCols).filter((c) => !hiddenCols.has(c));
    const visibleRows = rows.map((row, r) => ({ row, r })).filter(({ r }) => !hiddenRows.has(r));
    let pageRows = [];
    let pageCount = 1;
    if (!showAll && visibleRows.length > PAGE_SIZE) {
      const dataRows = visibleRows.filter(({ r }) => !(b.headerRow && r === 0));
      pageCount = Math.ceil(dataRows.length / PAGE_SIZE);
      const pg = clamp(pager.get(b.id) || 0, 0, pageCount - 1);
      pager.set(b.id, pg);
      pageRows.push(...dataRows.slice(pg * PAGE_SIZE, (pg + 1) * PAGE_SIZE));
    } else {
      const cap = showAll ? 300 : visibleRows.length;
      pageRows.push(...visibleRows.slice(0, cap));
    }

    const styles = sh.styles || [];
    const merges = sh.merges || [];
    const pageStart = pageRows.length ? pageRows[0].r : 0;
    const pageEnd = pageRows.length ? pageRows[pageRows.length - 1].r : 0;
    const anchors = new Map();
    const covered = new Set();
    for (const [r1, c1, r2, c2] of merges) {
      if (r1 < pageStart || r2 > pageEnd) continue;
      // 合并区里可见的锚点 / 跨度，隐藏的行列不占 span
      const visRows = [];
      for (let rr = r1; rr <= r2; rr++) if (!hiddenRows.has(rr)) visRows.push(rr);
      const visCols = [];
      for (let cc = c1; cc <= c2; cc++) if (!hiddenCols.has(cc)) visCols.push(cc);
      if (!visRows.length || !visCols.length) continue;
      const [ar, ac] = [visRows[0], visCols[0]];
      anchors.set(`${ar}:${ac}`, { rs: visRows.length, cs: visCols.length });
      for (const rr of visRows)
        for (const cc of visCols) if (!(rr === ar && cc === ac)) covered.add(`${rr}:${cc}`);
    }
    const styleAt = (r, c) => styles[cellOf(sh, r, c).s] || null;

    const headCells = visibleCols
      .filter((c) => !covered.has(`0:${c}`) && !(b.headerRow && hiddenRows.has(0)))
      .map((c) => {
        const m = anchors.get(`0:${c}`);
        const st = styleAt(0, c);
        const val = b.headerRow && rows[0] ? cellDisplayOf(sh, b, 0, c) : colName(c);
        const span = m && m.cs > 1 ? ` colspan="${m.cs}"` : "";
        return `<th data-r="0" data-c="${c}" data-sheet="${idx}"${span} style="width:${colW(c)}px;${cellCss(st, val)}">${esc(val)}</th>`;
      })
      .join("");

    const bodyRows = pageRows
      .filter(({ r }) => !(b.headerRow && r === 0))
      .map(({ r }) => {
        const cells = visibleCols
          .filter((c) => !covered.has(`${r}:${c}`))
          .map((c) => {
            const val = cellDisplayOf(sh, b, r, c);
            const st = styleAt(r, c);
            const m = anchors.get(`${r}:${c}`);
            const span =
              (m && m.rs > 1 ? ` rowspan="${m.rs}"` : "") +
              (m && m.cs > 1 ? ` colspan="${m.cs}"` : "");
            const num = /^-?[\d,]+(\.\d+)?%?$/.test(String(val).trim()) && String(val).trim() !== "";
            return `<td data-r="${r}" data-c="${c}" data-sheet="${idx}"${span} class="${num && !st?.align ? "num" : ""}" style="${cellCss(st, val)}">${esc(val)}</td>`;
          })
          .join("");
        const h = sh.heights?.[r] || 0;
        return `<tr${h ? ` style="height:${h}px"` : ""}>${b.showRowNo ? `<td class="rowno">${r + 1}</td>` : ""}${cells}</tr>`;
      })
      .join("");

    const totalW = (b.showRowNo ? 38 : 0) + visibleCols.reduce((n, c) => n + colW(c), 0);
    const useFit = b.fit !== false && window.innerWidth > 640;
    // 「适应」模式也不能把字压到看不清：列多时宁可横向滚动，也要保证 zoom ≥ 0.5，
    // 否则中文星期/日期会被缩到十几像素、显示成省略号。
    const zoomK = useFit
      ? clamp(((b.w || 700) - 24) / Math.max(totalW, 1), 0.5, 1)
      : clamp(b.zoom || 1, 0.3, 1);

    const caption = showAll
      ? `<div class="tbl-sheet-cap">${icon("table")}${esc(sh.name)}<span>${visibleRows.length} 行 × ${visibleCols.length} 列</span></div>`
      : "";

    return {
      idx,
      nCols,
      totalW,
      zoomK,
      rows: visibleRows.length,
      pageCount,
      html: `<div class="tbl-sheet" data-sheet="${idx}">${caption}
        <table data-sheet="${idx}" style="width:${totalW}px;zoom:${zoomK}"><colgroup>${b.showRowNo ? `<col style="width:38px">` : ""}${visibleCols
        .map((c) => `<col style="width:${colW(c)}px">`)
        .join("")}</colgroup>
        <thead>${hiddenRows.has(0) ? "" : `<tr>${b.showRowNo ? `<th class="rowno"></th>` : ""}${headCells}</tr>`}</thead><tbody>${bodyRows}</tbody></table>
      </div>`,
    };
  }

  const useFit = b.fit !== false && window.innerWidth > 640;
  const built = (showAll ? b.sheets.map((_, i) => i) : [b.active]).map(buildSheet);
  const first = built[0];
  const zoomLabel = b.fit !== false ? "适应" : `${Math.round((b.zoom || 1) * 100)}%`;
  const pageCount = first?.pageCount || 1;
  const total = first?.rows || 0;

  host.innerHTML = `
    <div class="tbl-head">
      <span class="tbl-name" title="${esc(b.name || "")}">${icon("table")}${esc(b.name || "表格")}</span>
      <span class="tbl-badge-ro" title="预览只读；点「转为在线表格」可直接编辑，或点文件图标用 Excel / WPS 打开">只读</span>
      <span class="tbl-mode" title="${b.mode === "link" ? `关联源文件：${esc(b.source?.path || "")}` : "内容保存在笔记里，不改动源文件"}">${b.mode === "link" ? "关联源文件" : "嵌入副本"}</span>
      <div class="tbl-tools">
        <button class="icon-btn" data-t="to-grid" title="把这张只读预览转成可编辑的在线表格（可嵌套、可增删行列；Ctrl+Z 可撤销）" style="width:auto;padding:0 8px;font-size:11.5px;font-weight:600;color:var(--accent)">转为在线表格</button>
        <button class="icon-btn" data-t="zoom" title="预览缩放：适应 / 100% / 75% / 50%" style="width:auto;padding:0 6px;font-size:11px;color:var(--muted)">${zoomLabel}</button>
        <button class="icon-btn" data-t="external" title="用 Excel / WPS 打开编辑（保存后自动同步回笔记）">${icon("file")}</button>
        <button class="icon-btn" data-t="chart" title="用选中区域生成图表">${icon("chart")}</button>
        <button class="icon-btn" data-t="density" title="切换行高">${icon("text")}</button>
        <button class="icon-btn" data-t="refresh" title="${b.mode === "link" ? "从源文件刷新" : "关联源文件"}">${icon("refresh")}</button>
        <button class="icon-btn" data-t="expand" title="${b.expanded ? "还原大小" : "放大到整页"}">${icon(b.expanded ? "collapse" : "expand")}</button>
        <button class="icon-btn" data-t="more" title="更多">${icon("more")}</button>
      </div>
    </div>
    <div class="tbl-wrap ${b.density === "compact" ? "dense" : ""} ${showAll ? "multi" : ""}">
      ${built.map((x) => x.html).join("")}
    </div>
    <div class="tbl-foot">
      <span>${showAll ? `${b.sheets.length} 个工作表` : `${total} 行 × ${first?.nCols || 0} 列`}</span>
      ${!showAll && pageCount > 1 ? `<span class="tbl-pager">第 ${(pager.get(b.id) || 0) + 1}/${pageCount} 页
        <button class="icon-btn" data-t="prev" ${(pager.get(b.id) || 0) === 0 ? "disabled" : ""}>${icon("chevron")}</button>
        <button class="icon-btn" data-t="next" ${(pager.get(b.id) || 0) >= pageCount - 1 ? "disabled" : ""}>${icon("chevron")}</button></span>` : ""}
      <span class="grow"></span>
      ${b.syncedAt ? `<span class="tbl-dirty" style="color:var(--accent)">已同步 ${new Date(b.syncedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</span>` : ""}
      ${isWatching(b.id) ? `<span class="tbl-dirty" style="color:var(--accent)">已连接 Excel，保存即同步</span>` : ""}
      ${b.truncated ? `<span class="tbl-badge">已截断，仅载入前 3000 行</span>` : ""}
      <span>${esc(b.source?.ext ? b.source.ext.toUpperCase() : "内嵌")}</span>
    </div>`;

  const wrap = host.querySelector(".tbl-wrap");

  host.querySelectorAll(".tbl-tab").forEach((tab) => {
    tab.onclick = () => {
      b.active = Number(tab.dataset.sheet);
      pager.delete(b.id);
      markDirty();
      renderTableBlock(b, host);
    };
  });

  host.querySelectorAll("[data-t]").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const act = btn.dataset.t;
      if (act === "external") openInOffice(b, host);
      if (act === "to-grid") { convertTableToOnline(b); return; }
      if (act === "sheets") { b.sheetMode = showAll ? "single" : "all"; markDirty(); renderTableBlock(b, host); return; }
      if (act === "zoom") {
        const steps = [["fit"], ["zoom", 1], ["zoom", 0.75], ["zoom", 0.5]];
        const cur = useFit ? 0 : b.zoom === 1 ? 1 : b.zoom === 0.75 ? 2 : 3;
        const next = steps[(cur + 1) % steps.length];
        if (next[0] === "fit") { b.fit = true; }
        else { b.fit = false; b.zoom = next[1]; }
        markDirty();
        renderTableBlock(b, host);
      }
      if (act === "density") { b.density = b.density === "compact" ? "comfortable" : "compact"; markDirty(); renderTableBlock(b, host); }
      if (act === "refresh") refreshTable(b, host);
      if (act === "chart") chartFromSelection(b);
      if (act === "expand") { window.__toggleExpand?.(b.id); return; }
      if (act === "prev" || act === "next") {
        pager.set(b.id, (pager.get(b.id) || 0) + (act === "next" ? 1 : -1));
        renderTableBlock(b, host);
      }
      if (act === "more") {
        const r = btn.getBoundingClientRect();
        tableMenu(b, host, r.left, r.bottom + 4);
      }
    };
  });

  host.querySelectorAll("table[data-sheet]").forEach((tb) => {
    bindCells(b, host, wrap, tb);
    bindColResize(b, host, tb);
  });
  applySelection(b, host);
  if (S.selBlock === b.id) host.closest(".block")?.classList.add("is-active");
}

function bindCells(b, host, wrap, table) {
  let dragging = false;
  table.addEventListener("pointerdown", (e) => {
    const td = e.target.closest("[data-r]");
    if (!td) return;
    if (e.target.closest(".col-grip")) return;
    const r = Number(td.dataset.r), c = Number(td.dataset.c);
    const cur = selMap.get(b.id);
    if (e.shiftKey && cur) selMap.set(b.id, { r1: cur.r1, c1: cur.c1, r2: r, c2: c });
    else selMap.set(b.id, { r1: r, c1: c, r2: r, c2: c });
    applySelection(b, host);
    dragging = true;
    S.selBlock = b.id;
  });
  table.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const td = e.target.closest("[data-r]");
    if (!td) return;
    const cur = selMap.get(b.id);
    if (!cur) return;
    const r = Number(td.dataset.r), c = Number(td.dataset.c);
    if (cur.r2 !== r || cur.c2 !== c) {
      selMap.set(b.id, { ...cur, r2: r, c2: c });
      applySelection(b, host);
    }
  });
  document.addEventListener("pointerup", () => (dragging = false));

  // 只读：双击给出提示，不进入编辑
  table.addEventListener("dblclick", (e) => {
    if (e.target.closest(".col-grip")) return;
    toast("预览是只读的；点「转为在线表格」可直接编辑，或点文件图标用 Excel / WPS 打开");
  });

  table.addEventListener("contextmenu", (e) => {
    const td = e.target.closest("[data-r]");
    if (!td) return;
    e.preventDefault();
    const r = Number(td.dataset.r), c = Number(td.dataset.c);
    if (!selMap.get(b.id)) selMap.set(b.id, { r1: r, c1: c, r2: r, c2: c });
    applySelection(b, host);
    showMenu(e.clientX, e.clientY, [
      { label: `用 ${b.cells?.length ? 1 : 1} 选区生成图表`.replace("1 选区", "选中区域"), icon: "chart", run: () => chartFromSelection(b) },
      { label: "复制该单元格文本", icon: "text", run: () => navigator.clipboard?.writeText(td.innerText || "") },
      "-",
      { label: "转为在线表格（可编辑、可嵌套）", icon: "table", run: () => convertTableToOnline(b) },
      { label: "用 Excel / WPS 打开", icon: "file", run: () => openInOffice(b, host) },
      { label: "导出为 CSV", icon: "download", run: () => exportTable(b, "csv") },
      { label: "导出为 Excel", icon: "download", run: () => exportTable(b, "xlsx") },
    ]);
  });
}

function mutate(b, host, fn) {
  pushUndo();
  fn();
  markDirty();
  renderTableBlock(b, host);
}

function mutateCol(sheet, c, before) {
  for (const row of sheet.rows) {
    while (row.length < c + 1) row.push("");
    row.splice(before ? c : c + 1, 0, "");
  }
  sheet.cols = Math.max(sheet.cols || 0, ...sheet.rows.map((r) => r.length));
}

function deleteCol(sheet, c) {
  for (const row of sheet.rows) row.splice(c, 1);
  sheet.cols = Math.max(0, ...sheet.rows.map((r) => r.length));
}

function applySelection(b, host) {
  const sel = selMap.get(b.id);
  host.querySelectorAll("td.sel, th.sel").forEach((td) => td.classList.remove("sel"));
  if (!sel) return;
  const r1 = Math.min(sel.r1, sel.r2), r2 = Math.max(sel.r1, sel.r2);
  const c1 = Math.min(sel.c1, sel.c2), c2 = Math.max(sel.c1, sel.c2);
  host.querySelectorAll("[data-r]").forEach((td) => {
    const r = Number(td.dataset.r), c = Number(td.dataset.c);
    if (r >= r1 && r <= r2 && c >= c1 && c <= c2) td.classList.add("sel");
  });
}

function editCell(b, host, td, sheet) {
  if (td.classList.contains("edit")) return;
  const r = Number(td.dataset.r), c = Number(td.dataset.c);
  const raw = cellRaw(sheet, b.formulas, r, c);
  td.classList.add("edit");
  td.textContent = raw;
  td.contentEditable = "true";
  td.focus();
  const range = document.createRange();
  range.selectNodeContents(td);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(range);

  const commit = (cancel = false) => {
    if (!td.isConnected) return;
    const v = td.textContent.trim();
    td.contentEditable = "false";
    td.classList.remove("edit");
    if (!cancel) {
      pushUndo();
      b.edits ||= {};
      b.edits[`${r}:${c}`] = v;
      markDirty();
      if (v.startsWith("=")) b.formulas[`${r}:${c}`] = v;
      else {
        delete b.formulas[`${r}:${c}`];
        sheet.rows[r] ||= [];
        while (sheet.rows[r].length < c) sheet.rows[r].push("");
        setCellText(sheet, r, c, v);
      }
      markDirty();
    }
    renderTableBlock(b, host);
  };
  td.onblur = () => commit(false);
  td.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); td.blur(); }
    if (e.key === "Escape") { e.preventDefault(); commit(true); }
  };
}

function bindColResize(b, host, table) {
  host.querySelectorAll(".col-grip").forEach((grip) => {
    const th = grip.closest("th");
    const c = Number(grip.dataset.col);
    let startX = 0;
    let startW = 0;

    grip.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      startX = e.clientX;
      startW = th.offsetWidth;
      const move = (ev) => {
        const w = Math.max(48, Math.round(startW + ev.clientX - startX));
        applyColWidth(c, w);
      };
      const up = () => {
        document.removeEventListener("pointermove", move);
        document.removeEventListener("pointerup", up);
        markDirty();
        renderTableBlock(b, host);
      };
      document.addEventListener("pointermove", move);
      document.addEventListener("pointerup", up);
    });

    grip.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 按内容自适应列宽
      let max = 56;
      host.querySelectorAll(`tbody td[data-c="${c}"]`).forEach((td) => {
        const span = Number(td.getAttribute("colspan") || 1);
        if (span === 1) max = Math.max(max, Math.min(320, td.scrollWidth + 18));
      });
      applyColWidth(c, max);
      markDirty();
      renderTableBlock(b, host);
    });

    function applyColWidth(col, w) {
      b.colW[col] = w;
      const tbl = host.querySelector("table");
      const colEl = host.querySelectorAll("colgroup col")[col + (host.querySelector("thead .rowno") ? 1 : 0)];
      if (colEl) colEl.style.width = `${w}px`;
      if (tbl) {
        const sum = [...host.querySelectorAll("colgroup col")].reduce((n, el) => n + (parseInt(el.style.width) || 0), 0);
        tbl.style.width = `${sum}px`;
      }
    }
  });
}

function tableMenu(b, host, x, y) {
  const sheet = b.sheets[b.active];
  showMenu(x, y, [
    { label: b.density === "compact" ? "切换为舒适行高" : "切换为紧凑行高", icon: "text", run: () => { b.density = b.density === "compact" ? "comfortable" : "compact"; markDirty(); renderTableBlock(b, host); } },
    { label: "显示/隐藏行号", icon: "table", run: () => { b.showRowNo = !b.showRowNo; markDirty(); renderTableBlock(b, host); } },
    { label: "首行作为表头", icon: "table", run: () => { b.headerRow = !b.headerRow; markDirty(); renderTableBlock(b, host); } },
    { label: "转为在线表格（可编辑、可嵌套）", icon: "table", run: () => convertTableToOnline(b) },
    "-",
    { label: "适应页面宽度", icon: "table", run: () => { b.w = Math.max(360, $("#sheet").offsetWidth - 96); markDirty(); renderTableBlock(b, host); } },
    { label: "整表生成图表", icon: "chart", run: () => chartFromSelection(b, true) },
    { label: "用 Excel / WPS 打开", icon: "file", run: () => openInOffice(b, host) },
    { label: "导出为 CSV", icon: "download", run: () => exportTable(b, "csv") },
    { label: "导出为 Excel", icon: "download", run: () => exportTable(b, "xlsx") },
    "-",
    { label: b.mode === "link" ? "从源文件刷新" : "关联源文件（可刷新、可写回）", icon: "refresh", run: () => refreshTable(b, host) },

  ]);
}

/* ---------------- 外部程序打开 + 自动同步 ---------------- */

function sheetRows(b, idx = b.active) {
  const sheet = b.sheets[idx];
  const n = Math.max(sheet.cols || 0, ...sheet.rows.map((r) => r.length), 0);
  return sheet.rows.map((_, r) => Array.from({ length: n }, (_, c) => String(cellDisplayOf(sheet, b, r, c) ?? "")));
}

export function stopBlockWatch(id) {
  stopWatch(id);
}

async function openInOffice(b, host) {
  try {
    let path = "";
    if (b.mode === "link" && b.source?.path) {
      path = b.source.path;
    } else {
      path = await resolveOpenPath(b);
    }
    if (!path) {
      path = await api.tableToTemp(b.id, b.name || "table.xlsx", [
        { name: b.sheets[b.active].name || "Sheet1", rows: sheetRows(b) },
      ]);
    }
    await saveNow();
    await api.openExternal(path);
    b.extPath = path;
    startWatch(b.id, path, async (changed, active) => {
      const data = await api.importTable(changed);
      if (!data?.sheets?.length) return false;
      if (!await saveEditedAsset(b, changed, active)) return false;
      const activeName = b.sheets[b.active]?.name;
      b.sheets = data.sheets;
      const idx = data.sheets.findIndex((s) => s.name === activeName);
      b.active = idx >= 0 ? idx : Math.min(b.active, data.sheets.length - 1);
      b.truncated = !!data.truncated;
      b.formulas = {};
      b.edits = {};
      b.syncedAt = Date.now();
      markDirty();
      renderTableBlock(b, host);
      return true;
    });
    renderTableBlock(b, host);
    toast(`已用 Excel / WPS 打开「${path.split(/[\\/]/).pop()}」，保存后笔记自动更新`, "ok");
  } catch (e) {
    toast(String(e), "err");
  }
}

/* ---------------- 图表 ---------------- */

function chartFromSelection(b, whole = false) {
  const sheet = b.sheets[b.active];
  const rows = sheet.rows || [];
  if (!rows.length) return toast("表格是空的", "err");
  let sel = selMap.get(b.id);
  if (whole || !sel) {
    const c = Math.max(1, Math.min(3, (sheet.cols || 2) - 1));
    sel = { r1: 0, c1: 0, r2: Math.min(rows.length - 1, 7), c2: c };
  }
  const r1 = Math.min(sel.r1, sel.r2), r2 = Math.max(sel.r1, sel.r2);
  const c1 = Math.min(sel.c1, sel.c2), c2 = Math.max(sel.c1, sel.c2);
  if (r2 === r1 || c2 === c1) return toast("请至少框选两行两列（首行为表头）", "err");

  const labels = [];
  for (let r = r1 + 1; r <= r2; r++) labels.push(cellDisplay(b, r, c1) || `第${r + 1}行`);
  const series = [];
  for (let c = c1 + 1; c <= c2; c++) {
    series.push({
      name: cellDisplay(b, r1, c) || `系列${c - c1}`,
      data: labels.map((_, k) => {
        const v = cellDisplay(b, r1 + 1 + k, c);
        return Number(String(v).replace(/[,\s]/g, "")) || 0;
      }),
    });
  }
  const kind = labels.length > 12 ? "line" : "bar";
  addBlock(
    "chart",
    {},
    {
      kind,
      labels,
      series,
      title: `${b.name || "表格"} · ${series.length > 1 ? series.length + " 个系列" : series[0]?.name || "图表"}`,
      sourceBlock: b.id,
    }
  );
  toast("已用选区生成图表", "ok");
}

const PALETTE = ["#2f9e8f", "#c69a4b", "#5b6ea8", "#c2543f", "#8a5a9a", "#4a7a52"];

export function renderChartSvg(b) {
  const labels = b.labels || [];
  const series = b.series || [];
  const W = 620, H = 250;
  if (!labels.length || !series.length) return `<div class="tbl-empty">暂无数据</div>`;
  const padL = 46, padR = 12, padT = 16, padB = 34;
  const iw = W - padL - padR, ih = H - padT - padB;

  if (b.kind === "pie") {
    const data = series[0].data.map((v) => Math.abs(v));
    const total = data.reduce((a, b2) => a + b2, 0) || 1;
    let acc = 0;
    const cx = W / 2 - 60, cy = H / 2, r = Math.min(ih, 150) / 2;
    const arcs = data
      .map((v, i) => {
        const a0 = (acc / total) * Math.PI * 2 - Math.PI / 2;
        acc += v;
        const a1 = (acc / total) * Math.PI * 2 - Math.PI / 2;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const x0 = cx + r * Math.cos(a0), y0 = cy + r * Math.sin(a0);
        const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
        return `<path d="M${cx} ${cy} L${x0.toFixed(1)} ${y0.toFixed(1)} A${r} ${r} 0 ${large} 1 ${x1.toFixed(1)} ${y1.toFixed(1)} Z" fill="${PALETTE[i % PALETTE.length]}" opacity=".88"/>`;
      })
      .join("");
    const legend = labels
      .map((l, i) => `<g transform="translate(${W - 190},${34 + i * 22})"><rect width="9" height="9" rx="2" fill="${PALETTE[i % PALETTE.length]}"/><text x="15" y="8.5" font-size="11" fill="var(--ink-2)">${esc(String(l)).slice(0, 12)}</text></g>`)
      .join("");
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${arcs}${legend}</svg>`;
  }

  const max = Math.max(1, ...series.flatMap((s) => s.data));
  const min = Math.min(0, ...series.flatMap((s) => s.data));
  const span = max - min || 1;
  const y = (v) => padT + ih - ((v - min) / span) * ih;
  const stepX = iw / Math.max(1, labels.length);
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((t) => {
      const yy = padT + ih * t;
      const val = Math.round(max - span * t);
      return `<line x1="${padL}" y1="${yy}" x2="${W - padR}" y2="${yy}" stroke="var(--line)" stroke-width="1"/><text x="${padL - 8}" y="${yy + 3.5}" text-anchor="end" font-size="9.5" fill="var(--muted)">${val}</text>`;
    })
    .join("");

  let body = "";
  if (b.kind === "line") {
    body = series
      .map((s, si) => {
        const pts = s.data.map((v, i) => `${(padL + stepX * (i + 0.5)).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
        return `<polyline points="${pts}" fill="none" stroke="${PALETTE[si % PALETTE.length]}" stroke-width="2" stroke-linejoin="round"/>` +
          s.data.map((v, i) => `<circle cx="${(padL + stepX * (i + 0.5)).toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.6" fill="${PALETTE[si % PALETTE.length]}"/>`).join("");
      })
      .join("");
  } else if (b.kind === "bar") {
    const groupW = stepX * 0.62;
    const barW = groupW / series.length;
    body = series
      .map((s, si) =>
        s.data
          .map((v, i) => {
            const x = padL + stepX * i + (stepX - groupW) / 2 + barW * si;
            const top = y(v);
            return `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${(barW - 2).toFixed(1)}" height="${Math.max(1, padT + ih - top).toFixed(1)}" rx="3" fill="${PALETTE[si % PALETTE.length]}" opacity=".9"/>`;
          })
          .join("")
      )
      .join("");
  }

  const xLabels = labels
    .map((l, i) => `<text x="${(padL + stepX * (i + 0.5)).toFixed(1)}" y="${H - 12}" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(String(l)).slice(0, 8)}</text>`)
    .join("");

  const legend = series
    .map((s, i) => `<g transform="translate(${padL + i * 92},${padT - 6})"><rect width="8" height="8" rx="2" fill="${PALETTE[i % PALETTE.length]}"/><text x="12" y="7.5" font-size="10" fill="var(--muted)">${esc(String(s.name)).slice(0, 8)}</text></g>`)
    .join("");

  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${grid}${body}${xLabels}${legend}</svg>`;
}

/* ---------------- 刷新 / 导出 ---------------- */

async function refreshTable(b, host) {
  try {
    let data = null;
    if (b.mode === "link" && b.source?.path) {
      data = await api.importTable(b.source.path);
    } else {
      const picked = await api.pickFile({ filters: [{ name: "表格文件", extensions: ["xlsx", "xls", "xlsm", "ods", "csv", "tsv"] }] });
      if (!picked) return;
      data = await api.importTable(picked);
    }
    if (!data || !data.sheets?.length) return toast("没有读到表格数据", "err");
    stopWatch(b.id);
    pushUndo();
    b.sheets = data.sheets;
    b.name = data.name || b.name;
    b.source = { path: data.path || b.source?.path || "", ext: data.ext };
    b.truncated = data.truncated;
    b.active = 0;
    b.mode = "link";
    b.formulas = {};
    pager.delete(b.id);
    markDirty();
    renderTableBlock(b, host);
    toast("表格已刷新", "ok");
  } catch (e) {
    toast(String(e), "err");
  }
}

export async function exportTable(b, kind) {
  const sheet = b.sheets[b.active];
  const rows = sheet.rows.map((row, ri) => cols(Math.max(sheet.cols || 0, row.length)).map((c) => String(cellDisplay(b, ri, c) ?? "")));
  const base = (b.name || "表格").replace(/\.[^.]+$/, "");
  if (kind === "csv") {
    const path = await api.pickSave({ defaultPath: `${base}.csv`, filters: [{ name: "CSV", extensions: ["csv"] }] });
    if (!path) return;
    const csv = rows.map((r) => r.map((v) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(",")).join("\r\n");
    await api.writeTextFile(path, "\ufeff" + csv);
    toast("已导出 CSV", "ok");
  } else {
    const path = await api.pickSave({ defaultPath: `${base}.xlsx`, filters: [{ name: "Excel", extensions: ["xlsx"] }] });
    if (!path) return;
    try {
      await api.exportXlsx(path, [{ name: sheet.name || "Sheet1", rows }]);
      toast("已导出 Excel", "ok");
    } catch (e) {
      toast(String(e), "err");
    }
  }
}

/* ---------------- 新建表格块 ---------------- */

export function tableBlockFromData(data, opts = {}) {
  const sheet = data.sheets?.[0] || { name: "Sheet1", rows: [], cols: 0 };
  // 按源文件列宽估算表格自然宽度，再夹到页面可用宽度：宽表尽量铺满页面
  const nCols = Math.max(sheet.cols || 0, ...(sheet.rows || []).map((r) => r.length), 1);
  const widths = sheet.widths || [];
  const natural = (opts.showRowNo === false ? 0 : 38) +
    Array.from({ length: nCols }, (_, i) => widths[i] || 110).reduce((a, b) => a + b, 0);
  const pageW = (document.querySelector("#sheet")?.offsetWidth || 900) - 108;
  const fitW = Math.min(Math.max(natural, 460), Math.max(420, pageW));
  return {
    type: "table",
    name: data.name || "表格",
    mode: opts.mode || "embed",
    source: { path: data.path || "", ext: data.ext || "" },
    sheets: data.sheets,
    active: 0,
    density: "comfortable",
    headerRow: true,
    showRowNo: true,
    fit: true,
    formulas: {},
    truncated: !!data.truncated,
    w: opts.w || fitW,
    h: opts.h || Math.min(640, 110 + sheet.rows.length * 24),
  };
}

/** 重新用内置解析器读取源文件/asset，恢复主题色等格式（老数据可能只存了纯文本） */
export async function reparseEmbeddedTable(b) {
  try {
    // 优先用随笔记保存的 asset：源文件路径（桌面/手机旧路径）往往已不存在
    let path = "";
    if (b.source?.asset) {
      try { path = await api.assetPath(b.source.asset); } catch {}
    }
    if (!path) path = b.source?.path || "";
    if (!path) {
      toast("找不到源文件，请用「重新选择源文件」指定", "err");
      return false;
    }
    const data = await api.importTable(path);
    if (!data?.sheets?.length) {
      toast("没有读到表格数据", "err");
      return false;
    }
    stopWatch(b.id);
    pushUndo();
    b.sheets = data.sheets;
    b.name = data.name || b.name;
    b.active = 0;
    b.mode = "embed";
    b.formulas = {};
    b.truncated = !!data.truncated;
    pager.delete(b.id);
    markDirty();
    toast("表格已重新解析：颜色、隐藏行列、日期/星期显示格式已恢复", "ok");
    return true;
  } catch (e) {
    toast(`重新解析失败：${e}`, "err");
    return false;
  }
}
