/* 网页剪藏：抓取（Rust 命令 clip_fetch / clip_image）→ 正文提取（DOMParser）→ 笔记内容块
 *
 * 设计：
 *  - 联网、字符集解码、图片落库在 Rust 端完成（不受 WebView CSP/CORS 限制）；
 *  - 正文提取是纯前端函数 extractArticle(html, url)，方便单独测试；
 *  - 只保留白名单标签（加粗 / 斜体 / 下划线 / 删除线 / 链接 / 代码 / 上下标 / 换行），
 *    输出 HTML 全部转义，链接只允许 http/https/mailto。
 */
import { S, createPage, selectPage, markDirty } from "./store.js";
import * as api from "./api.js";
import * as ui from "./ui.js";
import * as B from "./blocks.js";
import { esc, toast, openModal, closeModal } from "./util.js";
import { tr } from "./i18n.js";

const MAX_IMAGES = 24;
const MAX_BLOCKS = 400;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 30;

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "CANVAS", "SVG",
  "FORM", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "NAV", "HEADER", "FOOTER", "ASIDE",
  "DIALOG", "LINK", "META", "AUDIO", "VIDEO", "SOURCE", "TRACK", "MAP",
]);
const JUNK_RE = /(^|[\s_-])(comment|comments|reply|share|social|related|recommend|advert|ads?|cookie|subscribe|newsletter|popup|breadcrumb|pagination|pager|qrcode|reward|toolbar|sidebar)([\s_-]|$)/i;
const BLOCK_TAGS = new Set(["DIV", "SECTION", "ARTICLE", "MAIN", "UL", "OL", "TABLE", "PRE", "BLOCKQUOTE", "P", "FIGURE", "H1", "H2", "H3", "H4", "H5", "H6", "HR", "DL", "DD", "DT"]);

const escAttr = (s) => esc(String(s ?? "")).replace(/`/g, "&#96;");

function normText(s) {
  return String(s || "")
    .replace(/[\u200b-\u200d\ufeff\u00ad]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
function normInline(s) {
  return String(s || "").replace(/[\u200b-\u200d\ufeff\u00ad]/g, "").replace(/\s+/g, " ");
}
function safeLink(href, base) {
  const raw = String(href || "").trim();
  if (!raw || /^(javascript|data|vbscript|file):/i.test(raw) || raw.startsWith("#")) return "";
  try {
    const u = new URL(raw, base);
    if (!/^https?:$/.test(u.protocol) && u.protocol !== "mailto:") return "";
    return u.href;
  } catch {
    return "";
  }
}
function wrapTag(tag, inner) {
  return inner.trim() ? `<${tag}>${inner}</${tag}>` : inner;
}

/* ---------------- 图片地址解析 ---------------- */

function imageDesc(img, base) {
  if (!img) return null;
  if (img.getAttribute("role") === "presentation" || img.getAttribute("aria-hidden") === "true") return null;
  const attrs = ["data-src", "data-original", "data-actualsrc", "data-lazy-src", "data-url", "data-echo", "src"];
  let src = "";
  for (const a of attrs) {
    const v = (img.getAttribute(a) || "").trim();
    if (!v) continue;
    if (/^data:image\/gif;base64,R0lGODlhAQABA/i.test(v)) continue; // 懒加载占位图
    if (/^about:blank/i.test(v)) continue;
    src = v;
    break;
  }
  if (!src) {
    const ss = (img.getAttribute("srcset") || img.getAttribute("data-srcset") || "").trim();
    if (ss) {
      const parts = ss.split(",").map((x) => x.trim().split(/\s+/)[0]).filter(Boolean);
      src = parts[parts.length - 1] || "";
    }
  }
  if (!src) return null;
  if (src.startsWith("//")) src = "https:" + src;
  else if (!/^(https?:|data:image\/)/i.test(src)) {
    try { src = new URL(src, base).href; } catch { return null; }
  }
  if (!/^(https?:\/\/|data:image\/)/i.test(src)) return null;
  if (/^data:image\/(svg|gif)/i.test(src)) return null;
  if (src.startsWith("data:") && (src.length < 200 || src.length > 1.6e6)) return null;
  if (/\.(svg|ico)(\?|#|$)/i.test(src)) return null;
  const w = parseInt(img.getAttribute("width") || "0", 10) || 0;
  const h = parseInt(img.getAttribute("height") || "0", 10) || 0;
  if ((w && w < 48) || (h && h < 48)) return null; // 图标、表情、追踪像素
  if (/(^|[\/_.-])(spacer|blank|pixel|tracking|qr-?code|avatar|emoji|icon)([\/_.-]|$)/i.test(src.split("?")[0].slice(-80))) return null;
  const alt = normText(img.getAttribute("alt") || img.getAttribute("title") || "").slice(0, 100);
  return { kind: "image", src, alt };
}

/* ---------------- 行内 HTML 序列化（白名单） ---------------- */

function inlineToHtml(node, base) {
  let out = "";
  for (const ch of Array.from(node.childNodes || [])) {
    if (ch.nodeType === 3) {
      out += esc(normInline(ch.nodeValue));
      continue;
    }
    if (ch.nodeType !== 1) continue;
    const tag = ch.tagName;
    if (SKIP_TAGS.has(tag) || JUNK_RE.test(`${ch.className || ""} ${ch.id || ""}`)) continue;
    if (ch.hasAttribute("hidden") || ch.getAttribute("aria-hidden") === "true") continue;
    const style = (ch.getAttribute("style") || "").toLowerCase();
    if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(style)) continue;
    if (tag === "BR") { out += "<br>"; continue; }
    if (tag === "IMG") continue; // 图片由段级逻辑统一收集
    if (tag === "A") {
      const inner = inlineToHtml(ch, base);
      if (!inner.trim()) continue;
      const href = safeLink(ch.getAttribute("href"), base);
      out += href ? `<a href="${escAttr(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>` : inner;
      continue;
    }
    if (tag === "B" || tag === "STRONG") { out += wrapTag("b", inlineToHtml(ch, base)); continue; }
    if (tag === "I" || tag === "EM" || tag === "CITE") { out += wrapTag("i", inlineToHtml(ch, base)); continue; }
    if (tag === "U" || tag === "INS") { out += wrapTag("u", inlineToHtml(ch, base)); continue; }
    if (tag === "S" || tag === "STRIKE" || tag === "DEL") { out += wrapTag("s", inlineToHtml(ch, base)); continue; }
    if (tag === "CODE" || tag === "KBD" || tag === "TT") { out += wrapTag("code", inlineToHtml(ch, base)); continue; }
    if (tag === "SUP") { out += wrapTag("sup", inlineToHtml(ch, base)); continue; }
    if (tag === "SUB") { out += wrapTag("sub", inlineToHtml(ch, base)); continue; }
    if (tag === "MARK") { out += `<span style="background:#ffe58a">${inlineToHtml(ch, base)}</span>`; continue; }
    const inner = inlineToHtml(ch, base);
    if (!inner) continue;
    if (BLOCK_TAGS.has(tag)) {
      if (inner.trim()) out += (out && !out.endsWith("<br>") ? "<br>" : "") + inner;
    } else {
      out += inner;
    }
  }
  return out;
}

function cleanInlineHtml(html) {
  return String(html || "")
    .replace(/\u200b/g, "")
    .replace(/^(?:\s|<br>)+/, "")
    .replace(/(?:\s|<br>)+$/, "")
    .replace(/(<br>\s*){3,}/g, "<br><br>")
    .trim();
}

/* ---------------- 正文候选区打分 ---------------- */

function textOf(el) {
  return String(el?.textContent || "").replace(/\s+/g, " ").trim();
}

function scoreCandidate(el) {
  const total = textOf(el).length;
  if (total < 40) return 0;
  let blockLen = 0;
  let pCount = 0;
  el.querySelectorAll("p, li, h1, h2, h3, h4, blockquote, pre, td").forEach((n) => {
    const t = textOf(n).length;
    blockLen += t;
    if (t >= 18) pCount++;
  });
  let linkLen = 0;
  el.querySelectorAll("a").forEach((a) => { linkLen += textOf(a).length; });
  const density = Math.min(1, linkLen / Math.max(1, total));
  return Math.max(blockLen, total * 0.6) + pCount * 24 - density * total * 1.4;
}

function pickMain(doc) {
  const body = doc.body;
  if (!body) return null;
  const bodyScore = scoreCandidate(body);
  const sels = [
    ".rich_media_content", "#js_content", "article", "[role='article']",
    ".article-content", ".article_content", ".article-body", ".article__content",
    ".post-content", ".entry-content", ".content-body", ".markdown-body", ".story-content",
    "main", "[role='main']", "#content", ".content",
  ];
  let best = null;
  let bestScore = 0;
  const seen = new Set();
  for (const sel of sels) {
    for (const el of doc.querySelectorAll(sel)) {
      if (seen.has(el) || el === body) continue;
      seen.add(el);
      const s = scoreCandidate(el);
      if (s > bestScore) { bestScore = s; best = el; }
    }
  }
  if (!best) return body;
  // 语义区域得分接近或超过整个 body（去掉导航/广告后）就用它；否则退回 body
  return bestScore >= bodyScore * 0.55 ? best : body;
}

/* ---------------- 提取正文 ---------------- */

export function extractArticle(html, pageUrl) {
  const base = /^https?:\/\//i.test(pageUrl || "") ? pageUrl : "https://example.invalid/";
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  const meta = (sel) => {
    const el = doc.querySelector(sel);
    return el ? (el.getAttribute("content") || "").trim() : "";
  };
  const rawTitle = meta("meta[property='og:title']") || meta("meta[name='twitter:title']") || meta("meta[name='title']");
  let title = rawTitle || textOf(doc.querySelector("h1")) || textOf(doc.querySelector("title"));
  if (!rawTitle && title) {
    // 去掉「标题 - 站点名」这类后缀
    const m = title.match(/^(.{6,}?)\s+[-_|–—]\s+[^-_|–—]{2,24}$/);
    if (m) title = m[1];
  }
  title = normText(title).slice(0, 120);
  const site = normText(meta("meta[property='og:site_name']") || meta("meta[name='application-name']") || "") || (() => {
    try { return new URL(base).hostname.replace(/^www\./, ""); } catch { return ""; }
  })();
  const author = normText(meta("meta[name='author']") || meta("meta[property='article:author']") || "");
  const published = meta("meta[property='article:published_time']") || meta("meta[name='pubdate']") || "";
  const canonicalEl = doc.querySelector("link[rel='canonical']");
  let url = base;
  try {
    const c = canonicalEl && canonicalEl.getAttribute("href");
    url = c ? new URL(c, base).href : base;
  } catch { url = base; }

  // 清理噪音
  doc.querySelectorAll(SKIP_TAGS_LIST.join(",")).forEach((n) => n.remove());
  doc.querySelectorAll("*").forEach((el) => {
    if (!el.tagName || !el.parentNode) return;
    const cls = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""}`;
    if (JUNK_RE.test(cls) && !/^(ARTICLE|MAIN|BODY)$/.test(el.tagName)) {
      // 正文容器本身不误删：只清理不含长段落的噪音块
      const ps = el.querySelectorAll("p").length;
      if (!ps || textOf(el).length < 800) el.remove();
      return;
    }
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") el.remove();
  });

  const main = pickMain(doc);
  const blocks = [];
  const images = [];
  const seenImgs = new Set();
  let truncated = false;

  const addBlock = (b) => {
    if (!b) return;
    if (b.kind === "image") {
      if (seenImgs.has(b.src)) return;
      seenImgs.add(b.src);
      images.push(b.src);
    }
    if (blocks.length >= MAX_BLOCKS) { truncated = true; return; }
    blocks.push(b);
  };

  const collectImgs = (el) => {
    for (const img of Array.from(el.querySelectorAll("img"))) {
      const d = imageDesc(img, base);
      if (d) addBlock(d);
    }
  };

  const guessLang = (pre) => {
    const code = pre.querySelector("code");
    const cls = `${pre.className || ""} ${code?.className || ""}`;
    const m = cls.match(/language-([a-z0-9+#]+)/i);
    return m ? m[1] : "代码";
  };

  const tableRows = (tableEl) => {
    const rows = [];
    const trs = Array.from(tableEl.querySelectorAll("tr")).filter((tr) => tr.closest("table") === tableEl);
    for (const tr of trs) {
      if (rows.length >= MAX_TABLE_ROWS) { truncated = true; break; }
      const cells = Array.from(tr.children).filter((c) => c.tagName === "TH" || c.tagName === "TD");
      const row = cells.slice(0, MAX_TABLE_COLS).map((c) => {
        const clone = c.cloneNode(true);
        clone.querySelectorAll("br").forEach((br) => br.replaceWith("\n"));
        return normText(clone.textContent).replace(/\s*\n\s*/g, "\n").slice(0, 1000);
      });
      if (row.length) rows.push(row);
    }
    return rows;
  };

  const walkList = (listEl, ordered, level) => {
    for (const li of Array.from(listEl.children).filter((c) => c.tagName === "LI")) {
      if (blocks.length >= MAX_BLOCKS) { truncated = true; return; }
      const nested = [];
      const body = li.cloneNode(true);
      body.querySelectorAll("ul, ol").forEach((sub) => {
        nested.push({ el: sub.cloneNode(true), ordered: sub.tagName === "OL" });
        sub.remove();
      });
      const imgs = [];
      body.querySelectorAll("img").forEach((im) => { const d = imageDesc(im, base); if (d) imgs.push(d); });
      // 列表项里的 img 不参与行内文本
      const html = cleanInlineHtml(inlineToHtml(body, base));
      const text = normText(body.textContent);
      if (text || html) {
        addBlock({ kind: "list_item", ordered, level: Math.min(level, 5), html: html || esc(text), text });
      }
      imgs.forEach((d) => addBlock(d));
      for (const sub of nested) walkList(sub.el, sub.ordered, level + 1);
    }
  };

  const walk = (el, opts = {}) => {
    let inlineBuf = [];
    const flushInline = () => {
      if (!inlineBuf.length) return;
      const box = document.createElement("div");
      for (const n of inlineBuf) box.appendChild(n.cloneNode(true));
      inlineBuf = [];
      const imgs = [];
      box.querySelectorAll("img").forEach((im) => { const d = imageDesc(im, base); if (d) imgs.push(d); });
      const html = cleanInlineHtml(inlineToHtml(box, base));
      const text = normText(box.textContent);
      if (text || html) addBlock({ kind: opts.quote ? "quote" : "paragraph", html: html || esc(text), text });
      imgs.forEach((d) => addBlock(d));
    };

    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType === 3) {
        if (normText(node.nodeValue)) inlineBuf.push(node);
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag)) continue;
      if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") continue;
      const style = (node.getAttribute("style") || "").toLowerCase();
      if (/display\s*:\s*none|visibility\s*:\s*hidden/.test(style)) continue;
      if (/^H[1-6]$/.test(tag)) {
        flushInline();
        const html = cleanInlineHtml(inlineToHtml(node, base));
        const text = normText(node.textContent);
        if (text) addBlock({ kind: "heading", level: Number(tag[1]), html: html || esc(text), text });
        continue;
      }
      if (tag === "P") {
        flushInline();
        const imgs = [];
        node.querySelectorAll("img").forEach((im) => { const d = imageDesc(im, base); if (d) imgs.push(d); });
        const html = cleanInlineHtml(inlineToHtml(node, base));
        const text = normText(node.textContent);
        if (text || html) addBlock({ kind: opts.quote ? "quote" : "paragraph", html: html || esc(text), text });
        imgs.forEach((d) => addBlock(d));
        continue;
      }
      if (tag === "HR") { flushInline(); continue; }
      if (tag === "IMG") { flushInline(); const d = imageDesc(node, base); if (d) addBlock(d); continue; }
      if (tag === "FIGURE") {
        flushInline();
        node.querySelectorAll("img").forEach((im) => { const d = imageDesc(im, base); if (d) addBlock(d); });
        const cap = node.querySelector("figcaption");
        if (cap) {
          const t = normText(cap.textContent);
          if (t) addBlock({ kind: "paragraph", html: `<i>${esc(t)}</i>`, text: t });
        }
        continue;
      }
      if (tag === "PRE") {
        flushInline();
        const code = node.textContent.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
        if (code) addBlock({ kind: "code", text: code.slice(0, 8000), lang: guessLang(node) });
        continue;
      }
      if (tag === "BLOCKQUOTE") {
        flushInline();
        walk(node, { ...opts, quote: true });
        continue;
      }
      if (tag === "UL" || tag === "OL") {
        flushInline();
        walkList(node, tag === "OL", 0);
        continue;
      }
      if (tag === "TABLE") {
        flushInline();
        const rows = tableRows(node);
        if (rows.length) addBlock({ kind: "table", rows, text: "" });
        continue;
      }
      if (tag === "DIV" || tag === "SECTION" || tag === "ARTICLE" || tag === "MAIN" || tag === "BODY" || tag === "DETAILS" || tag === "DL" || tag === "DD" || tag === "DT") {
        const hasBlock = Array.from(node.children).some((c) => BLOCK_TAGS.has(c.tagName));
        if (hasBlock) {
          flushInline();
          walk(node, opts);
        } else {
          const imgs = Array.from(node.querySelectorAll("img")).map((im) => imageDesc(im, base)).filter(Boolean);
          const t = normText(node.textContent);
          if (t) inlineBuf.push(node);
          else if (imgs.length) {
            flushInline();
            imgs.forEach((d) => addBlock(d));
          }
        }
        continue;
      }
      // 其余行内标签
      if (normText(node.textContent) || node.querySelector("img")) inlineBuf.push(node);
    }
    flushInline();
  };

  if (main) walk(main);

  // 首尾处理：去掉与标题重复的首个 heading；连续的相同段落去重（部分站点会重复输出）
  let out = blocks;
  if (title && out.length && out[0].kind === "heading" && title.startsWith(out[0].text.slice(0, 12))) {
    out = out.slice(1);
  }
  out = out.filter((b, i) => !(b.kind === "paragraph" && i > 0 && b.text.length > 30 && out[i - 1].kind === "paragraph" && out[i - 1].text === b.text));

  return { title, site, author, published, url, blocks: out, truncated };
}

const SKIP_TAGS_LIST = ["script", "style", "noscript", "template", "iframe", "svg", "canvas", "form", "button", "input", "select", "textarea", "nav", "header", "footer", "aside", "dialog", "link", "meta", "object", "embed"];

/* ---------------- 内容块估计高度 & 生成墨云笔记块 ---------------- */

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

/**
 * 把 extractArticle 的结果转成墨云笔记内容块（顺序纵向排版）。
 * opts.fetchImage(url) → Promise<{asset, data_url}>；为 null 时不下载图片（只保留 data: 内嵌图）。
 */
export async function articleToBlocks(article, opts = {}) {
  const fetchImage = opts.fetchImage || null;
  const onProgress = opts.onProgress || (() => {});
  const now = Date.now();
  let seq = 0;
  const mkId = () => `b_${now.toString(36)}${(seq++).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const out = [];
  let y = 0;
  let images = 0;
  let imagesFailed = 0;
  let imagesSkipped = 0;
  let listNum = 0;
  let prevListLevel = -1;

  const remoteImgs = (article.blocks || []).filter((b) => b.kind === "image" && !/^data:image\//i.test(b.src));
  const downloadTotal = Math.min(remoteImgs.length, MAX_IMAGES);

  for (const d of article.blocks || []) {
    if (d.kind === "image") {
      if (images >= MAX_IMAGES) { imagesSkipped++; continue; }
      if (/^data:image\//i.test(d.src)) {
        if (d.src.length > 1.6e6) { imagesSkipped++; continue; }
        const w = 560;
        out.push({ id: mkId(), type: "image", x: 0, y, w, dataUrl: d.src, caption: d.alt || "" });
        images++;
        y += 40 + 10; // 真实高度由图片 onload 计算；给个保守占位
        continue;
      }
      if (!fetchImage) { imagesSkipped++; continue; }
      try {
        onProgress(Math.min(images + 1, downloadTotal), downloadTotal);
        const meta = await fetchImage(d.src);
        if (!meta?.asset && !meta?.data_url) { imagesFailed++; continue; }
        const w = 560;
        const block = { id: mkId(), type: "image", x: 0, y, w, caption: d.alt || "" };
        if (meta.asset) block.asset = meta.asset;
        else if (meta.data_url) block.dataUrl = meta.data_url;
        out.push(block);
        images++;
        y += 40 + 10;
      } catch {
        imagesFailed++;
      }
      continue;
    }
    if (d.kind === "table") {
      const rows = d.rows || [];
      if (!rows.length) continue;
      const cols = Math.max(...rows.map((r) => r.length), 1);
      const h = Math.min(460, 80 + rows.length * 28);
      out.push({
        id: mkId(), type: "table", name: "网页表格", mode: "embed", source: { path: "", ext: "" },
        sheets: [{ name: "Sheet1", rows: rows.map((r) => r.slice()), cols }],
        active: 0, density: "comfortable", headerRow: true, showRowNo: false, fit: true,
        formulas: {}, truncated: false, x: 0, y, w: Math.min(860, 150 + cols * 100), h,
      });
      y += h + 20;
      continue;
    }
    if (d.kind === "code") {
      if (!String(d.text || "").trim()) continue;
      const lines = d.text.split("\n").length;
      const h = Math.min(460, 56 + lines * 20);
      out.push({ id: mkId(), type: "code", x: 0, y, w: 700, h, lang: d.lang || "代码", code: d.text });
      y += h + 20;
      continue;
    }
    if (!d.html?.trim()) continue;
    let html = d.html;
    if (d.kind === "heading") {
      const lvl = d.level || 2;
      const fs = lvl <= 2 ? 1.32 : lvl === 3 ? 1.16 : 1.06;
      html = `<b style="font-size:${fs}em">${html}</b>`;
      y += lvl <= 2 ? 8 : 2;
    } else if (d.kind === "quote") {
      html = `<span style="color:var(--ink-2)">${html}</span>`;
    } else if (d.kind === "list_item") {
      const level = Math.min(4, d.level || 0);
      if (d.ordered) {
        if (level !== prevListLevel || listNum === 0) listNum = 0;
        listNum += 1;
      } else {
        listNum = 0;
      }
      prevListLevel = level;
      const bullet = d.ordered ? `${listNum}.` : "•";
      html = `<span style="display:inline-block;padding-left:${level * 18}px">${bullet} ${html}</span>`;
    } else {
      listNum = 0;
    }
    const h = estimateTextHeight(html, 700);
    out.push({ id: mkId(), type: "text", x: 0, y, w: 700, html });
    y += h + 12;
  }
  return { blocks: out, images, imagesFailed, imagesSkipped, truncated: !!article.truncated, endY: y };
}

/* ---------------- 弹窗 ---------------- */

/* ---------------- 浏览器扩展协议（剪贴板） ----------------
 * 扩展把「页面 HTML + 标题/网址」编码进 text/html 开头的注释：
 *   <!--INKNOTE-CLIP:1:<base64(JSON.stringify({v:1,title,url,html}))>--><h1>…</h1>
 * 墨云笔记在粘贴（Ctrl+V）时识别该注释，直接用其中的 HTML 生成剪藏页面，无需联网再抓一次。 */
const CLIP_MARK = "INKNOTE-CLIP:1:";

export function buildInkClipHtml(payload) {
  const json = JSON.stringify({ v: 1, ...payload });
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  const b64 = btoa(bin);
  return `<!--${CLIP_MARK}${b64}--><h1>${esc(payload.title || "")}</h1><p>${esc(payload.url || "")}</p>`;
}

export function parseInkClipHtml(clipHtml) {
  const m = /<!--INKNOTE-CLIP:1:([A-Za-z0-9+/=_-]+)-->/i.exec(String(clipHtml || ""));
  if (!m) return null;
  try {
    const bin = atob(m[1].replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const data = JSON.parse(new TextDecoder("utf-8").decode(bytes));
    if (!data || typeof data !== "object" || typeof data.html !== "string") return null;
    return { title: String(data.title || ""), url: String(data.url || ""), html: data.html, mode: String(data.mode || "page"), withImages: data.withImages !== false };
  } catch {
    return null;
  }
}

/** 把「抓到的网页 HTML / 扩展剪贴板 HTML」整理成墨云笔记新页面（当前分区顶部）。 */
export async function clipHtmlToPage(html, url, opts = {}) {
  const article = extractArticle(html || "", url || "");
  if (!/^https?:\/\//i.test(article.url || "") && /^https?:\/\//i.test(url || "")) article.url = url;
  if (!article.blocks.length) {
    throw new Error(tr("没有识别到正文内容（可能需要登录，或是纯图片 / 视频页面）"));
  }
  const res = await articleToBlocks(article, {
    fetchImage: opts.includeImages === false ? null : (u) => api.clipImage(u, article.url),
    onProgress: opts.onProgress,
  });
  if (!res.blocks.length) throw new Error(tr("没有可保存的内容"));
  const now = new Date();
  const p2 = (n) => String(n).padStart(2, "0");
  const when = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())} ${p2(now.getHours())}:${p2(now.getMinutes())}`;
  const siteLabel = article.site || article.url || tr("来源");
  const sourceHtml = `<span style="color:var(--muted);font-size:12px">${tr("来源")}：<a href="${escAttr(article.url || "")}" target="_blank" rel="noopener noreferrer">${esc(siteLabel)}</a> · ${tr("剪藏于")} ${when}</span>`;
  res.blocks.push({ id: `b_${Date.now().toString(36)}src`, type: "text", x: 0, y: res.endY + 8, w: 700, html: sourceHtml });
  const title = String(opts.title || article.title || article.site || "网页剪藏").trim().slice(0, 120) || "网页剪藏";
  const pageObj = createPage(S.sectionId, { title, blocks: res.blocks, top: true });
  pageObj.sourceUrl = article.url || url || "";
  pageObj.clippedAt = Date.now();
  markDirty();
  ui.renderAll();
  selectPage(pageObj.id);
  B.growSheet();
  return { page: pageObj, title, blocks: res.blocks.length - 1, images: res.images, imagesFailed: res.imagesFailed, article };
}

export function openWebClip(prefillUrl = "") {
  openModal({
    title: tr("网页剪藏"),
    wide: false,
    body: `
      <div class="ai-media clip-modal">
        <p class="clip-lead">${tr("粘贴网页链接，自动提取标题、正文、列表、表格和图片，保存为当前分区的新页面。")}</p>
        <div class="clip-row">
          <input id="clip-url" class="clip-input" type="url" spellcheck="false" autocomplete="off"
            placeholder="${tr("粘贴网页链接，如 https://mp.weixin.qq.com/s/…")}" value="${escAttr(prefillUrl)}" />
          <button type="button" class="btn" id="clip-paste">${tr("粘贴")}</button>
        </div>
        <label class="clip-opt"><input type="checkbox" id="clip-images" checked> ${tr("下载正文图片（存进笔记附件，离线也能看）")}</label>
        <div class="ai-actions">
          <button type="button" class="btn primary" id="clip-go">${tr("开始剪藏")}</button>
          <span class="ai-status" id="clip-status"></span>
        </div>
        <p class="set-note">${tr("适合公众号、博客、新闻等以文字为主的网页；需要登录、付费或纯视频页面无法剪藏。不会执行网页里的脚本。")}<br>${tr("装了「墨云笔记网页剪藏」浏览器扩展后，在网页上点一下即可复制，回到这里（或任意页面）按 Ctrl+V 直接生成剪藏页面。")}</p>
      </div>`,
    foot: `<button class="btn" data-k="cancel">${tr("关闭")}</button>`,
    onMount: (body, foot) => {
      const input = body.querySelector("#clip-url");
      const pasteBtn = body.querySelector("#clip-paste");
      const imgChk = body.querySelector("#clip-images");
      const goBtn = body.querySelector("#clip-go");
      const statusEl = body.querySelector("#clip-status");
      const setStatus = (msg, bad = false) => {
        statusEl.textContent = msg || "";
        statusEl.style.color = bad ? "var(--md-error, #b3261e)" : "var(--md-on-surface-variant)";
      };
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      if (prefillUrl) { setTimeout(() => { input.focus(); input.select(); }, 50); } else { setTimeout(() => input.focus(), 50); }

      pasteBtn.onclick = async () => {
        try {
          const t = await navigator.clipboard.readText();
          if (t && t.trim()) { input.value = t.trim(); setStatus(""); }
          else toast(tr("剪贴板里没有文字，请直接 Ctrl+V 粘贴"), "err");
        } catch {
          input.focus();
          toast(tr("无法读取剪贴板，请在输入框里按 Ctrl+V 粘贴"), "err");
        }
      };
      input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); goBtn.click(); } };

      goBtn.onclick = async () => {
        if (goBtn.disabled) return;
        const raw = input.value.trim();
        if (!raw) { setStatus(tr("请先粘贴网页链接"), true); input.focus(); return; }
        goBtn.disabled = true;
        pasteBtn.disabled = true;
        const oldLabel = goBtn.textContent;
        goBtn.textContent = tr("剪藏中…");
        try {
          setStatus(tr("正在获取网页…"));
          const page = await api.clipFetch(raw);
          setStatus(tr("正在提取正文…"));
          const out = await clipHtmlToPage(page.html || "", page.url || raw, {
            includeImages: imgChk.checked,
            onProgress: (i, total) => setStatus(`${tr("正在保存图片")} ${i}/${total}…`),
          });
          closeModal();
          const extra = out.images ? `、${out.images} ${tr("张图片")}` : "";
          const failed = out.imagesFailed ? `（${out.imagesFailed} ${tr("张图片下载失败已跳过")}）` : "";
          toast(`${tr("已剪藏")}「${out.title.length > 16 ? `${out.title.slice(0, 16)}…` : out.title}」：${out.blocks} ${tr("个内容块")}${extra}${failed}`, "ok");
        } catch (e) {
          setStatus(String(e?.message || e), true);
        } finally {
          goBtn.disabled = false;
          pasteBtn.disabled = false;
          goBtn.textContent = oldLabel || tr("开始剪藏");
        }
      };
    },
  });
}

export const _internals = { imageDesc, safeLink, cleanInlineHtml, estimateTextHeight };
