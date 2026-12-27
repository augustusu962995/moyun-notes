/* 导出：Markdown / 独立 HTML / 整本笔记本 HTML / 打印 */

import { stripHtml, esc } from "./util.js";
import { cellDisplay, renderChartSvg } from "./table.js";

const sheetOf = (b) => b.sheets?.[b.active] || { rows: [], cols: 0 };

export function tableToRows(b) {
  const sheet = sheetOf(b);
  const n = Math.max(sheet.cols || 0, ...sheet.rows.map((r) => r.length), 0);
  return sheet.rows.map((_, r) =>
    Array.from({ length: n }, (_, c) => {
      const v = String(cellDisplay(b, r, c) ?? "");
      return /^-?\d[\d,]*(?:\.\d+)?$/.test(v.trim()) ? v.replace(/,/g, "") : v;
    })
  );
}

export function pageToMarkdown(page) {
  const out = [`# ${page.title || "无标题页面"}`, ""];
  if (page.tags?.length) out.push(page.tags.map((t) => `#${t}`).join(" "), "");
  for (const b of page.blocks || []) {
    if (b.type === "text") {
      const txt = stripHtml(b.html)
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join("\n\n");
      out.push(txt, "");
    } else if (b.type === "todo") {
      for (const it of b.items || []) out.push(`- [${it.done ? "x" : " "}] ${it.text || ""}`);
      out.push("");
    } else if (b.type === "code") {
      out.push("```", b.code || "", "```", "");
    } else if (b.type === "table") {
      const rows = tableToRows(b);
      if (rows.length) {
        out.push(`**${b.name || "表格"}**`, "");
        out.push(`| ${rows[0].map(esc).join(" | ")} |`);
        out.push(`| ${rows[0].map(() => "---").join(" | ")} |`);
        for (const r of rows.slice(1)) out.push(`| ${r.map(esc).join(" | ")} |`);
        out.push("");
      }
    } else if (b.type === "grid") {
      // 嵌套表格在 Markdown 里无法真正嵌套：外层单元格写成「文字 〔子表：…〕」，导出 HTML 会保留真嵌套
      const mdText = (cell, depth = 0) => {
        if (cell && typeof cell === "object") {
          const own = String(cell.text ?? "");
          const sub = cell.table?.rows?.length
            ? cell.table.rows.map((r) => (r || []).map((x) => mdText(x, depth + 1)).filter(Boolean).join(" / ")).filter(Boolean).join("；")
            : "";
          return [own, sub && depth < 4 ? `〔子表：${sub}〕` : ""].filter(Boolean).join(" ");
        }
        return String(cell ?? "");
      };
      const rows = (b.rows || []).filter((r) => r.some((c) => mdText(c).trim()));
      if (rows.length) {
        const n = Math.max(...rows.map((r) => r.length), 1);
        const cells = (r) => Array.from({ length: n }, (_, i) => esc(mdText(r[i]).replace(/\|/g, "\\|").replace(/\n/g, "<br>")));
        out.push(`| ${cells(rows[0]).join(" | ")} |`);
        out.push(`| ${Array.from({ length: n }, () => "---").join(" | ")} |`);
        for (const r of rows.slice(1)) out.push(`| ${cells(r).join(" | ")} |`);
        out.push("");
      }
    } else if (b.type === "image") {
      out.push(`![${b.caption || ""}](${b.asset || ""})`, "");
    } else if (b.type === "file") {
      out.push(`[附件：${b.name}](${b.asset || ""})`, "");
    } else if (b.type === "combo") {
      const txt = stripHtml(b.html).split("\n").map((l) => l.trim()).filter(Boolean).join("\n\n");
      if (txt) out.push(txt, "");
      for (const it of b.items || []) {
        if (it.kind === "image") out.push(`![${it.caption || it.name || "图片"}](${it.asset || ""})`);
        else out.push(`- 附件：${it.name || "文件"}${it.kind === "doc" && it.html ? `\n\n${stripHtml(it.html)}` : ""}`);
      }
      out.push("");
    } else if (b.type === "doc") {
      out.push(`**Word 文档**：${b.name || ""}`, "");
    } else if (b.type === "chart") {
      out.push(`（图表：${b.title || ""}，${b.kind}）`, "");
    }
  }
  out.push("---", `导出时间：${new Date().toLocaleString("zh-CN")} · 墨云笔记 InkNote`);
  return out.join("\n");
}

const TABLE_CSS = `
.tbl-wrap table{border-collapse:collapse;font-size:12.5px;width:auto}
.tbl-wrap th,.tbl-wrap td{border:1px solid #ddd8cc;padding:5px 9px;text-align:left}
.tbl-wrap th{background:#f1efe7;font-weight:600}
.tbl-wrap .rowno{background:#f6f4ee;color:#8b948d;text-align:center}
`;

/** 在线表格（含嵌套表格）→ 独立 HTML：保留真正的嵌套 <table> */
function gridExportTable(g) {
  const rows = g.rows || [];
  const n = Math.max(1, ...rows.map((r) => r.length));
  const cellHtml = (cell, tag) => {
    if (cell && typeof cell === "object") {
      const own = String(cell.text ?? "").replace(/\n/g, "<br>");
      const sub = cell.table ? gridExportTable(cell.table) : "";
      return `<${tag}>${own ? `<div>${esc(own)}</div>` : ""}${sub}</${tag}>`;
    }
    return `<${tag}>${esc(String(cell ?? "")).replace(/\n/g, "<br>")}</${tag}>`;
  };
  const head = rows[0] || [];
  return `<table>
    <thead><tr>${Array.from({ length: n }, (_, i) => cellHtml(head[i] ?? "", "th")).join("")}</tr></thead>
    <tbody>${rows.slice(1).map((r) => `<tr>${Array.from({ length: n }, (_, i) => cellHtml(r[i] ?? "", "td")).join("")}</tr>`).join("")}</tbody>
  </table>`;
}

function blockHtml(b) {
  switch (b.type) {
    case "text": {
      const html = (b.html || "").replace(/<span class="pg-link"[^>]*>(.*?)<\/span>/g, "[[$1]]");
      return `<div class="blk text" style="font-size:${b.size || 14.5}px">${html || ""}</div>`;
    }
    case "todo":
      return `<div class="blk"><ul class="todo">${(b.items || [])
        .map((i) => `<li class="${i.done ? "done" : ""}"><span class="box">${i.done ? "✓" : ""}</span>${esc(i.text)}</li>`)
        .join("")}</ul></div>`;
    case "code":
      return `<div class="blk"><div class="code"><div class="code-h">${esc(b.lang || "代码")}</div><pre>${esc(b.code || "")}</pre></div></div>`;
    case "table": {
      const rows = tableToRows(b);
      const head = rows[0] || [];
      return `<div class="blk"><div class="tbl-name">${esc(b.name || "表格")}</div><div class="tbl-wrap"><table>
        <thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
        <tbody>${rows.slice(1).map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody>
      </table></div></div>`;
    }
    case "grid": {
      return `<div class="blk"><div class="tbl-wrap">${gridExportTable(b)}</div></div>`;
    }
    case "image":
      return `<div class="blk"><img class="pic" ${b.asset ? `data-asset="${esc(b.asset)}"` : `src="${b.dataUrl || ""}"`} alt="${esc(b.caption || "")}"/>${b.caption ? `<div class="cap">${esc(b.caption)}</div>` : ""}</div>`;
    case "file":
      return `<div class="blk"><div class="file">📎 ${esc(b.name || "附件")} <span>${b.displaySize || ""}</span></div></div>`;
    case "chart":
      return `<div class="blk"><div class="chart">${renderChartSvg(b)}</div></div>`;
    case "ink":
      return `<div class="blk"><div class="ink">（手写笔迹：${(b.strokes || []).length} 笔）</div></div>`;
    case "doc":
      return `<div class="blk"><div class="file">📄 ${esc(b.name || "Word 文档")}</div>${b.html ? `<div class="docx">${b.html}</div>` : ""}</div>`;
    case "combo":
      return `<div class="blk combo"><div class="text">${b.html || ""}</div><ul class="files">${(b.items || [])
        .map((i) => `<li>${i.kind === "image" ? "🖼" : i.kind === "table" ? "📊" : i.kind === "doc" ? "📄" : "📎"} ${esc(i.name || "附件")}</li>`)
        .join("")}</ul></div>`;
    default:
      return "";
  }
}

export function pageToHtml(page, { title } = {}) {
  const body = (page.blocks || []).map(blockHtml).join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>${esc(title || page.title || "墨云笔记导出")}</title>
<style>
  body{margin:0;background:#efece4;font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;color:#16201e;line-height:1.8}
  .page{max-width:860px;margin:34px auto 60px;background:#fffefb;padding:56px 64px 80px;border-radius:4px;box-shadow:0 8px 30px rgba(20,30,28,.12)}
  h1{font-size:28px;margin:0 0 6px;letter-spacing:-.02em}
  .meta{color:#8b948d;font-size:12px;margin-bottom:26px}
  .tag{color:#1f7a6f;background:#e2f0ec;border-radius:4px;padding:1px 6px;font-size:12px;margin-right:6px}
  .blk{margin:16px 0}
  .text p{margin:0 0 8px}
  ul.todo{list-style:none;padding:0;margin:0}
  ul.todo li{display:flex;gap:8px;align-items:flex-start;padding:3px 0}
  ul.todo .box{width:16px;height:16px;border:1.5px solid #cfc8b8;border-radius:4px;display:inline-grid;place-items:center;font-size:11px;color:#fff;margin-top:4px;flex:0 0 auto}
  ul.todo li.done .box{background:#1f7a6f;border-color:#1f7a6f}
  ul.todo li.done{color:#8b948d;text-decoration:line-through}
  .code{border:1px solid #e2ddd1;border-radius:8px;overflow:hidden}
  .code-h{background:#f3f0e8;padding:4px 10px;font-size:11px;color:#8b948d;border-bottom:1px solid #e2ddd1}
  pre{margin:0;padding:10px 12px;font-family:Consolas,monospace;font-size:12.5px;white-space:pre-wrap}
  .tbl-name{font-weight:600;font-size:13px;margin-bottom:6px}
  ${TABLE_CSS}
  .pic{max-width:100%;border-radius:8px}
  .cap{font-size:11.5px;color:#8b948d;text-align:center;margin-top:4px}
  .file{background:#f6f4ee;border:1px solid #e2ddd1;border-radius:8px;padding:9px 12px;font-size:13px}
  .chart{background:#fff;border:1px solid #e2ddd1;border-radius:8px;padding:10px}
  .chart svg{width:100%;height:auto}
  .ink{color:#8b948d;font-size:12px}
  footer{margin-top:40px;color:#a8b0a9;font-size:11px;border-top:1px solid #e2ddd1;padding-top:12px}
</style></head><body><div class="page">
<h1>${esc(page.title || "无标题页面")}</h1>
<div class="meta">${(page.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join("")}${new Date(page.updated || Date.now()).toLocaleString("zh-CN")}</div>
${body}
<footer>由墨云笔记 InkNote 导出</footer>
</div></body></html>`;
}

export function notebookToHtml(notebook, sectionPages) {
  const toc = sectionPages
    .map(
      (sec) => `<h3>${esc(sec.name)}</h3><ul>${sec.pages
        .map((p, i) => `<li><a href="#${p.id}">${esc(p.title || "无标题页面")}</a></li>`)
        .join("")}</ul>`
    )
    .join("");
  const pagesHtml = sectionPages
    .flatMap((sec) => sec.pages)
    .map((p) => `<section class="page" id="${p.id}"><h1>${esc(p.title || "无标题页面")}</h1><div class="meta">${new Date(p.updated || Date.now()).toLocaleString("zh-CN")}</div>${(p.blocks || []).map(blockHtml).join("")}</section>`)
    .join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(notebook.name)} · 墨云笔记</title>
<style>
 body{margin:0;background:#efece4;font-family:"Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;color:#16201e;line-height:1.8}
 .toc{max-width:860px;margin:30px auto;background:#fffefb;padding:30px 40px;border-radius:4px;box-shadow:0 8px 30px rgba(20,30,28,.1)}
 .toc h1{margin:0 0 8px;font-size:24px}
 .toc h3{font-size:13px;color:#1f7a6f;margin:18px 0 6px;letter-spacing:.05em}
 .toc ul{list-style:none;padding:0;margin:0}
 .toc a{color:#16201e;text-decoration:none;font-size:13.5px}
 .toc a:hover{color:#1f7a6f}
 .page{max-width:860px;margin:26px auto;background:#fffefb;padding:46px 56px 60px;border-radius:4px;box-shadow:0 8px 30px rgba(20,30,28,.1)}
 .page h1{font-size:25px;margin:0 0 4px}
 .meta{color:#8b948d;font-size:12px;margin-bottom:20px}
 .blk{margin:14px 0}
 ul.todo{list-style:none;padding:0}
 ul.todo li{display:flex;gap:8px}
 ul.todo .box{width:16px;height:16px;border:1.5px solid #cfc8b8;border-radius:4px;display:inline-grid;place-items:center;margin-top:5px;flex:0 0 auto}
 ul.todo li.done .box{background:#1f7a6f;border-color:#1f7a6f;color:#fff}
 .code{border:1px solid #e2ddd1;border-radius:8px;overflow:hidden}
 .code-h{background:#f3f0e8;padding:4px 10px;font-size:11px;color:#8b948d}
 pre{margin:0;padding:10px;font-family:Consolas,monospace;font-size:12.5px;white-space:pre-wrap}
 ${TABLE_CSS}
 .pic{max-width:100%}
 .chart svg{width:100%}
</style></head><body>
<div class="toc"><h1>${esc(notebook.name)}</h1><div class="meta">共 ${sectionPages.reduce((n, s) => n + s.pages.length, 0)} 个页面 · 导出于 ${new Date().toLocaleString("zh-CN")}</div>${toc}</div>
${pagesHtml}
</body></html>`;
}
