/* 外部笔记迁移（前端转换部分）：
 *  - Obsidian 仓库 / Notion 导出 ZIP 的 Markdown → 墨云笔记内容块（标题、段落、列表、待办、引用、代码、表格、图片、[[双链]]）
 *  - 导出 Obsidian 兼容仓库用的附件清单与链接改写
 */
import { esc } from "./util.js";

function estHeight(html, width = 700) {
  if (typeof document === "undefined") return 60;
  const d = document.createElement("div");
  d.innerHTML = String(html || "").replace(/<br\s*\/?>/gi, "\n");
  const t = (d.textContent || "").replace(/\u200b/g, "");
  const perLine = Math.max(16, Math.floor(width / 18));
  let lines = 0;
  for (const line of t.split("\n")) lines += Math.max(1, Math.ceil(line.length / perLine));
  return Math.max(38, lines * 27 + 12);
}

/** 行内 Markdown → 安全 HTML（先转义，再还原有限的几种语法） */
export function inlineMd(raw) {
  let s = esc(String(raw ?? ""));
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(`<code>${c}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  // 行内图片/外链
  s = s.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, (_, t, u) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  s = s.replace(/==([^=\n]+)==/g, '<span style="background:#ffe58a">$1</span>');
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)] ?? "");
  return s;
}

function stripFrontmatter(md) {
  let s = String(md || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(s);
  if (fm) s = s.slice(fm[0].length);
  return s.replace(/%%[\s\S]*?%%/g, ""); // Obsidian 注释
}

function parseFrontmatter(md) {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(String(md || "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"));
  if (!m) return null;
  const props = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line.trim());
    if (kv) props[kv[1]] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return props;
}

/** 推断导入页面的标题：frontmatter title / 首个 H1 / 清理后的文件名 */
export function vaultPageTitle(name, md) {
  const fm = parseFrontmatter(md);
  if (fm?.title) return String(fm.title).slice(0, 120);
  const s = stripFrontmatter(md);
  const h = /^\s*#\s+(.+?)\s*#*\s*$/m.exec(s);
  if (h && h[1].trim()) return h[1].trim().slice(0, 120);
  return String(name || "无标题笔记").replace(/\s+[0-9a-f]{32}$/i, "").replace(/\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "").trim().slice(0, 120) || "无标题笔记";
}

function makeTableBlock(id, rows, name = "导入的表格") {
  const cols = Math.max(...rows.map((r) => r.length), 1);
  const h = Math.min(560, 90 + rows.length * 28);
  return {
    id, type: "table", name, mode: "embed", source: { path: "", ext: "" },
    sheets: [{ name: "Sheet1", rows, cols }], active: 0, density: "comfortable",
    headerRow: true, showRowNo: false, fit: true, formulas: {}, truncated: false,
    x: 0, y: 0, w: Math.min(860, 160 + cols * 100), h,
  };
}

/**
 * Markdown（Obsidian / Notion 导出）→ 墨云笔记内容块（纵向排版）。
 * resolveAsset(ref) 返回对应附件名（如 abc.png），找不到返回空串。
 */
export function vaultMdToBlocks(md, resolveAsset = () => "") {
  const text = stripFrontmatter(md);
  const lines = text.split("\n");
  const out = [];
  let y = 0;
  let seq = 0;
  const seed = Date.now();
  const mkId = () => `b_${seed.toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const pushText = (html, gap = 12) => {
    const h = estHeight(html, 700);
    out.push({ id: mkId(), type: "text", x: 0, y, w: 700, html });
    y += h + gap;
  };
  const pushImage = (alt, ref) => {
    const asset = resolveAsset(String(ref || "").trim());
    if (!asset) return false;
    out.push({ id: mkId(), type: "image", x: 0, y, w: 560, asset, caption: String(alt || "").slice(0, 120) });
    y += 380;
    return true;
  };

  let todo = null;
  const flushTodo = () => {
    if (!todo) return;
    out.push({ id: mkId(), type: "todo", x: 0, y, w: 580, items: todo });
    y += todo.length * 32 + 18;
    todo = null;
  };

  const isImgLine = (line) => {
    const m1 = /^\s*!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(line);
    if (m1) return { alt: m1[1], ref: m1[2].replace(/^<|>$/g, "") };
    const m2 = /^\s*!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]\s*$/.exec(line);
    if (m2) return { alt: "", ref: m2[1] };
    return null;
  };

  let i = 0;
  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    const html = para.map((l) => inlineMd(l)).join("<br>");
    para = [];
    pushText(html);
  };

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    if (/^\s*```/.test(line)) {
      flushPara(); flushTodo();
      const langRaw = line.replace(/^\s*```/, "").trim();
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]);
      i++;
      if (code.length) {
        const h = Math.min(460, 56 + code.length * 20);
        out.push({ id: mkId(), type: "code", x: 0, y, w: 640, h, lang: langRaw || "代码", code: code.join("\n") });
        y += h + 18;
      }
      continue;
    }

    // 标题
    const hm = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (hm) {
      flushPara(); flushTodo();
      const lvl = hm[1].length;
      const size = lvl <= 1 ? 1.45 : lvl === 2 ? 1.3 : lvl === 3 ? 1.16 : 1.06;
      y += lvl <= 2 ? 6 : 2;
      pushText(`<b style="font-size:${size}em">${inlineMd(hm[2])}</b>`);
      i++;
      continue;
    }

    // 图片独占一行
    const img = isImgLine(line);
    if (img) {
      flushPara(); flushTodo();
      if (!pushImage(img.alt, img.ref)) {
        pushText(`<span style="color:var(--muted)">[图片${img.alt ? `：${esc(img.alt)}` : ""}]</span>`);
      }
      i++;
      continue;
    }

    // 水平线
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { flushPara(); flushTodo(); i++; continue; }

    // 表格
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1] || "")) {
      flushPara(); flushTodo();
      const split = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/\\\|/g, "|"));
      const rows = [split(line)];
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(split(lines[i++]));
      const dup = rows.filter((r, idx) => r.some((c) => c !== "") || idx === 0);
      if (dup.length) {
        const tb = makeTableBlock(mkId(), dup);
        tb.y = y;
        out.push(tb);
        y += tb.h + 20;
      }
      continue;
    }

    // 待办 / 无序 / 有序列表
    const todoM = /^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/.exec(line);
    if (todoM) {
      flushPara();
      todo ||= [];
      todo.push({ text: todoM[3].replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a).slice(0, 500), done: todoM[2].toLowerCase() === "x" });
      i++;
      continue;
    }
    flushTodo();
    const ulM = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    const olM = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    if ((ulM || olM) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      const m = ulM || olM;
      const indent = Math.min(4, Math.floor(m[1].replace(/\t/g, "  ").length / 2));
      const body = m[2].replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a);
      const bullet = olM ? `${(olM[0].match(/^\s*(\d+)/) || [, "1"])[1]}.` : "•";
      pushText(`<span style="display:inline-block;padding-left:${indent * 18}px">${bullet} ${inlineMd(body)}</span>`, 8);
      i++;
      continue;
    }

    // 引用
    if (/^\s*>\s?/.test(line)) {
      flushPara(); flushTodo();
      const q = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ""));
      pushText(`<span style="color:var(--ink-2)">${q.map((l) => inlineMd(l)).join("<br>")}</span>`);
      continue;
    }

    if (!line.trim()) { flushPara(); flushTodo(); i++; continue; }
    para.push(line);
    i++;
  }
  flushPara(); flushTodo();
  return out;
}

/** 收集页面里需要随仓库一起带走的附件名（图片、附件、图文块内条目） */
export function collectPageAssets(page) {
  const set = new Set();
  for (const b of page?.blocks || []) {
    if (b.type === "image" || b.type === "file") {
      if (b.asset) set.add(b.asset);
    } else if (b.type === "combo") {
      for (const it of b.items || []) if (it?.asset) set.add(it.asset);
    }
  }
  return [...set];
}

/** 把 pageToMarkdown 输出里的内部附件名改写为 Obsidian 仓库里的相对路径 attachments/<asset> */
export function rewriteVaultAssetLinks(md, assets) {
  let out = String(md || "");
  for (const a of assets || []) {
    if (!a) continue;
    out = out.split(`](${a})`).join(`](attachments/${a})`);
  }
  return out;
}
