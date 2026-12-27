/* OneNote .one 导入：把 Rust 解析出的 OneDoc 转成墨云笔记的页面与内容块
 * 后端输出结构：{ title, pages: [{ title, blocks: [{ kind, text, html?, ordered?, level?, rows?, asset?, alt? }] }], warnings } */
import { esc } from "./util.js";

function estimateTextHeight(html, width = 700) {
  if (typeof document === "undefined") return 60;
  const d = document.createElement("div");
  d.innerHTML = String(html || "").replace(/<br\s*\/?>/gi, "\n");
  const text = (d.textContent || "").replace(/\u200b/g, "");
  const perLine = Math.max(16, Math.floor(width / 18));
  let lines = 0;
  for (const line of text.split("\n")) lines += Math.max(1, Math.ceil(line.length / perLine));
  return Math.max(38, lines * 27 + 12);
}

const safeHtml = (b) => b.html || esc(String(b.text || "")).replace(/\n/g, "<br>");

const RICH_MAX_ROWS = 300, RICH_MAX_COLS = 40, RICH_MAX_DEPTH = 3;

/** OneNote 结构化表格（rich_rows）→ 在线表格 rows；单元格为字符串或 { text, table }，最多 3 层，超深层摊成文字 */
function richRows(v, depth = 0) {
  const src = Array.isArray(v?.rows) ? v.rows : [];
  const rows = [];
  for (const r of src) {
    if (rows.length >= RICH_MAX_ROWS) break;
    if (!Array.isArray(r)) continue;
    const row = [];
    for (const cell of r) {
      if (row.length >= RICH_MAX_COLS) break;
      if (cell && typeof cell === "object" && !Array.isArray(cell) && cell.table) {
        const own = String(cell.text ?? "").trim().slice(0, 2000);
        if (depth + 1 < RICH_MAX_DEPTH) {
          const sub = richRows(cell.table, depth + 1);
          if (sub.rows.length) { row.push({ text: own, table: { rows: sub.rows, cols: sub.cols, headerRow: false, widths: [], heights: [], pad: "s" } }); continue; }
        }
        // 第 4 层起摊成文字
        const flat = richToText(cell.table, depth + 1);
        row.push([own, flat].filter(Boolean).join("\n").slice(0, 2000));
      } else {
        row.push(String(cell ?? "").slice(0, 2000));
      }
    }
    if (row.length) rows.push(row);
  }
  const cols = Math.max(0, ...rows.map((r) => r.length), Math.min(RICH_MAX_COLS, Number(v?.cols) || 0));
  for (const r of rows) while (r.length < cols) r.push("");
  return { rows, cols: Math.max(1, ...rows.map((r) => r.length), 1) };
}

function richToText(v, depth = 0) {
  if (depth > 4) return "";
  const lines = [];
  for (const r of Array.isArray(v?.rows) ? v.rows : []) {
    if (!Array.isArray(r)) continue;
    lines.push(r.map((c) => (c && typeof c === "object" ? [String(c.text ?? ""), richToText(c.table, depth + 1)].filter(Boolean).join(" ") : String(c ?? ""))).join(" / "));
  }
  return lines.join("；");
}

/** 单页 OneNote blocks → 墨云笔记 blocks（纵向排版，id 唯一） */
export function onePageToInkBlocks(page, seed = Date.now()) {
  const out = [];
  let seq = 0;
  let y = 0;
  let images = 0;
  const mkId = () => `b_${seed.toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const listCounters = [];
  let prevLevel = -1;

  for (const b of page?.blocks || []) {
    const kind = b.kind || "paragraph";
    if (kind === "image") {
      if (!b.asset) continue;
      images++;
      const w = 520;
      out.push({
        id: mkId(), type: "image", x: 0, y, w, asset: b.asset,
        caption: b.alt && b.alt !== "图片" && b.alt !== "图片附件" ? String(b.alt).slice(0, 120) : "",
      });
      y += 380;
      continue;
    }
    if (kind === "table") {
      // 单元格里有嵌套表格：直接导入成可编辑在线表格（grid），保留 文字 + 子表同格
      if (b.rich_rows && Array.isArray(b.rich_rows.rows) && b.rich_rows.rows.length) {
        const rr = richRows(b.rich_rows);
        if (rr.rows.length) {
          out.push({
            id: mkId(), type: "grid", x: 0, y, w: Math.min(880, 160 + rr.cols * 110),
            rows: rr.rows, cols: rr.cols, headerRow: false, widths: [], heights: [], pad: "m",
          });
          y += Math.max(120, rr.rows.length * 36 + 66) + 16;
          continue;
        }
      }
      const rows = Array.isArray(b.rows) ? b.rows.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? "")) : [])) : [];
      if (!rows.length) continue;
      const cols = Math.max(...rows.map((r) => r.length), 1);
      const h = Math.min(560, 80 + rows.length * 28);
      out.push({
        id: mkId(), type: "table", name: "OneNote 表格", mode: "embed", source: { path: "", ext: "" },
        sheets: [{ name: "Sheet1", rows, cols }], active: 0, density: "comfortable",
        headerRow: true, showRowNo: false, fit: true, formulas: {}, truncated: false,
        x: 0, y, w: Math.min(860, 160 + cols * 100), h,
      });
      y += h + 20;
      continue;
    }
    const text = String(b.text || "").trim();
    const htmlIn = safeHtml(b);
    if (!text && !htmlIn.trim()) continue;

    let html = htmlIn;
    if (kind === "heading") {
      html = `<b style="font-size:1.32em">${htmlIn}</b>`;
      y += 8;
    } else if (kind === "list_item") {
      const level = Math.min(5, Math.max(0, Number(b.level) || 0));
      if (level <= prevLevel) listCounters.length = level + 1;
      prevLevel = level;
      let bullet = "•";
      if (b.ordered) {
        listCounters[level] = (listCounters[level] || 0) + 1;
        bullet = `${listCounters[level]}.`;
      } else {
        listCounters[level] = 0;
      }
      html = `<span style="display:inline-block;padding-left:${level * 18}px">${bullet} ${htmlIn}</span>`;
    } else if (kind === "note") {
      html = `<span style="color:var(--muted);font-size:13px">${esc(text)}</span>`;
    } else {
      prevLevel = -1;
      listCounters.length = 0;
    }
    const h = estimateTextHeight(html, 700);
    out.push({ id: mkId(), type: "text", x: 0, y, w: 700, html });
    y += h + 12;
  }
  return { blocks: out, images, endY: y };
}

/** 整份 OneDoc → 待创建的笔记本 / 分区 / 页面 */
export function oneDocToImport(doc, fileName = "") {
  const stem = String(fileName || "").split(/[\\/]/).pop().replace(/\.one$/i, "").trim();
  const base = String(doc?.title || stem || "OneNote 导入").trim() || "OneNote 导入";
  const notebookName = (stem || base).slice(0, 60);
  const sectionName = (doc?.title || base).slice(0, 60);
  const seed = Date.now();
  const pages = [];
  let totalBlocks = 0;
  let totalImages = 0;
  for (const p of doc?.pages || []) {
    const conv = onePageToInkBlocks(p, seed + pages.length);
    totalBlocks += conv.blocks.length;
    totalImages += conv.images;
    pages.push({ title: String(p.title || `未命名页面 ${pages.length + 1}`).slice(0, 120), blocks: conv.blocks });
  }
  return { notebookName, sectionName, pages, totalBlocks, totalImages, warnings: doc?.warnings || [] };
}
