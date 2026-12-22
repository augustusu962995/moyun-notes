/* 主题包 / 模板包：解析、校验、导入导出、分享码与模板库
   ------------------------------------------------------------------
   - 单主题：.inktheme.json   { format:"inknote-theme", version:1, name, light:{}, dark:{} }
   - 单模板：.inktpl.json     { format:"inknote-template", version:1, name, blocks:[…] }
   - 模板包：.inktplpack.json { format:"inknote-tplpack", version:1, name, templates:[…] }
   - 组合包：.inkpack.json    { format:"inknote-pack", version:1, name, themes:[…], templates:[…] }
   分享码：INKNOTE-PACK1:<base64(utf8 json)>。
   所有内容都先校验/净化再用：颜色只允许十六进制；模板只收文字/待办/表格/代码块，
   HTML 走白名单标签 + 内联样式白名单，不执行脚本。 */

import { S, markDirty, applyTheme, currentPage } from "./store.js";
import { $, esc, icon, uid, toast, openModal, closeModal, promptModal, confirmModal } from "./util.js";
import * as api from "./api.js";
import { THEME_TOKENS, isHexColor, sanitizeTheme, readComputedPalette, activeCustomTheme } from "./theme.js";

export const SHARE_PREFIX = "INKNOTE-PACK1:";
const MAX_PACK_TEXT = 320 * 1024;
const MAX_BLOCKS = 60;
const MAX_TEMPLATES = 40;
const MAX_THEMES = 16;
const MAX_HTML = 50_000;

const prefs = () => S.db.prefs;

function ensurePrefs() {
  const p = prefs();
  if (!Array.isArray(p.themeLibrary)) p.themeLibrary = [];
  if (!Array.isArray(p.customTemplates)) p.customTemplates = [];
  if (typeof p.customThemeId !== "string") p.customThemeId = "";
  return p;
}

export function getCustomTemplates() {
  return ensurePrefs().customTemplates;
}

/* ---------------- 分享码 ---------------- */

function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}
function b64ToUtf8(b64) {
  const clean = String(b64 || "").replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new Error("分享码内容不是有效的 Base64");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function encodeShareCode(obj) {
  return SHARE_PREFIX + utf8ToB64(JSON.stringify(obj));
}

export function decodeShareCode(text) {
  const s = String(text || "").trim();
  if (!s.startsWith(SHARE_PREFIX)) throw new Error("不是墨云笔记的分享码（应以 INKNOTE-PACK1: 开头）");
  const json = b64ToUtf8(s.slice(SHARE_PREFIX.length));
  return JSON.parse(json);
}

/* ---------------- 文本清洗 ---------------- */

function parseHtmlDoc(html) {
  return new DOMParser().parseFromString(`<!doctype html><body><div id="__r">${String(html || "")}</div></body>`, "text/html");
}

const OK_TAGS = new Set([
  "B", "STRONG", "I", "EM", "U", "S", "STRIKE", "SUB", "SUP", "SPAN", "DIV", "P", "BR",
  "UL", "OL", "LI", "H1", "H2", "H3", "H4", "A", "CODE", "PRE", "MARK", "BLOCKQUOTE",
]);
const OK_STYLE_PROPS = [
  "color", "background", "background-color", "font-size", "font-weight", "font-style",
  "font-family", "text-decoration", "text-align", "text-decoration-line", "line-height",
  "display", "padding-left", "margin-left", "margin-top", "margin-bottom", "letter-spacing",
  "white-space", "vertical-align", "text-indent", "text-transform",
];
const DANGEROUS_CSS = /url\s*\(|expression\s*\(|javascript:|@import|behavior\s*:|-moz-binding/i;

function cleanInlineStyle(raw, doc) {
  if (!raw) return "";
  const probe = doc.createElement("span");
  probe.setAttribute("style", String(raw));
  const out = [];
  for (const p of OK_STYLE_PROPS) {
    const v = probe.style.getPropertyValue(p);
    if (!v || DANGEROUS_CSS.test(v)) continue;
    out.push(`${p}:${v}`);
  }
  return out.join(";");
}

/** 文本块 HTML 白名单净化（主题/模板包来自外部，必须当作不可信输入） */
export function sanitizePackHtml(html) {
  const doc = parseHtmlDoc(String(html || "").slice(0, MAX_HTML * 2));
  const root = doc.getElementById("__r");
  if (!root) return "";
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) continue;
      if (child.nodeType !== 1) { child.remove(); continue; }
      const tag = child.tagName;
      if (!OK_TAGS.has(tag)) {
        // 危险标签整棵丢弃；普通未知标签解包保留文字
        if (/^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED|LINK|META|BASE|FORM|INPUT|BUTTON|TEXTAREA|SELECT|SVG|MATH|TEMPLATE|NOSCRIPT)$/i.test(tag)) {
          child.remove();
          continue;
        }
        walk(child);
        const frag = doc.createDocumentFragment();
        while (child.firstChild) frag.appendChild(child.firstChild);
        child.replaceWith(frag);
        continue;
      }
      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        if (name === "style") {
          const css = cleanInlineStyle(attr.value, doc);
          if (css) child.setAttribute("style", css); else child.removeAttribute("style");
        } else if (name === "href" && tag === "A") {
          const href = attr.value.trim();
          if (/^(https?:|mailto:)/i.test(href)) {
            child.setAttribute("href", href);
            child.setAttribute("target", "_blank");
            child.setAttribute("rel", "noopener noreferrer");
          } else child.removeAttribute("href");
        } else {
          child.removeAttribute(attr.name);
        }
      }
      walk(child);
    }
  };
  walk(root);
  return root.innerHTML.slice(0, MAX_HTML);
}

/* ---------------- 模板校验 ---------------- */

function estimateTextHeight(html, width) {
  const probe = parseHtmlDoc(html);
  const text = (probe.body.textContent || "").replace(/\u200b/g, "");
  const perLine = Math.max(16, Math.floor((width || 680) / 18));
  let lines = 0;
  for (const line of text.split("\n")) lines += Math.max(1, Math.ceil(line.length / perLine));
  return Math.max(38, lines * 27 + 12);
}

function colName(i) {
  let s = "";
  let n = i;
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
}

function cleanTableBlock(b, id, y) {
  const rawSheets = Array.isArray(b.sheets) ? b.sheets.slice(0, 6) : [];
  const sheets = [];
  for (let si = 0; si < rawSheets.length; si++) {
    const s = rawSheets[si];
    if (!s || typeof s !== "object" || !Array.isArray(s.rows)) continue;
    const rows = [];
    const rawRows = s.rows.slice(0, 200);
    let maxCols = 0;
    for (const row of rawRows) {
      if (!Array.isArray(row)) { rows.push([]); continue; }
      const cells = row.slice(0, 30).map((c) => {
        if (c && typeof c === "object") return String(c.v ?? "").slice(0, 500);
        return String(c ?? "").slice(0, 500);
      });
      maxCols = Math.max(maxCols, cells.length);
      rows.push(cells);
    }
    if (!rows.length || !maxCols) continue;
    const cols = Math.max(1, Math.min(30, Number(s.cols) || maxCols));
    for (const r of rows) while (r.length < cols) r.push("");
    const widths = Array.isArray(s.widths)
      ? s.widths.slice(0, cols).map((w) => Math.max(40, Math.min(420, Number(w) || 110)))
      : [];
    const heights = Array.isArray(s.heights)
      ? s.heights.slice(0, rows.length).map((h) => Math.max(0, Math.min(300, Number(h) || 0)))
      : [];
    sheets.push({
      name: String(s.name || `Sheet${si + 1}`).slice(0, 30),
      rows, cols, widths, heights,
      styles: [],
      merges: [],
    });
  }
  if (!sheets.length) return null;
  const width = Math.max(260, Math.min(960, Number(b.w) || 720));
  const totalRows = sheets[0].rows.length || 1;
  const height = Math.max(120, Math.min(560, 70 + totalRows * 26));
  return {
    id, type: "table", x: 0, y, w: width, h: height,
    name: String(b.name || "模板表格").slice(0, 60), mode: "embed",
    source: { path: "", ext: String(b.source?.ext || "xlsx").slice(0, 8) },
    sheets, active: 0, density: "comfortable",
    headerRow: b.headerRow !== false, showRowNo: false,
    fit: true, formulas: {}, truncated: false,
  };
}

export function sanitizeTemplate(raw, index = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("模板格式不正确");
  if (raw.format && raw.format !== "inknote-template" && raw.format !== "inknote-tpl") {
    throw new Error("不是墨云模板（format 应为 inknote-template）");
  }
  const name = String(raw.name || "").trim().slice(0, 40);
  if (!name) throw new Error("模板缺少名称（name）");
  if (!Array.isArray(raw.blocks) || !raw.blocks.length) throw new Error(`模板「${name}」没有内容块（blocks）`);
  if (raw.blocks.length > MAX_BLOCKS) throw new Error(`模板「${name}」内容块超过 ${MAX_BLOCKS} 个`);
  const blocks = [];
  let y = 0;
  for (const b of raw.blocks) {
    if (!b || typeof b !== "object") continue;
    const type = String(b.type || "text");
    const width = Math.max(120, Math.min(960, Number(b.w) || 680));
    if (type === "text") {
      const html = sanitizePackHtml(String(b.html || ""));
      if (!html.replace(/<[^>]+>/g, "").trim() && !/<img/i.test(html)) continue;
      blocks.push({ type: "text", x: 0, y, w: width, html });
      y += estimateTextHeight(html, width) + 12;
    } else if (type === "todo") {
      const rawItems = Array.isArray(b.items) ? b.items.slice(0, 60) : Array.isArray(b.rows) ? b.rows.slice(0, 60) : [];
      const items = rawItems.map((it) => ({
        text: String(it && typeof it === "object" ? it.text ?? it.v ?? "" : it ?? "").slice(0, 200),
        done: !!(it && typeof it === "object" && it.done),
      }));
      if (!items.length) continue;
      const height = 46 + items.length * 28;
      blocks.push({ type: "todo", x: 0, y, w: Math.max(200, Math.min(820, width)), items, h: height });
      y += height + 12;
    } else if (type === "code") {
      const code = String(b.code || "").slice(0, 8000);
      if (!code.trim()) continue;
      const lines = code.split("\n").length;
      const height = Math.max(100, Math.min(480, 70 + lines * 20));
      blocks.push({ type: "code", x: 0, y, w: Math.max(240, Math.min(900, width)), h: height, lang: String(b.lang || "代码").slice(0, 24), code });
      y += height + 12;
    } else if (type === "table") {
      const tb = cleanTableBlock(b, "", y);
      if (!tb) continue;
      tb.w = Math.min(tb.w, 960);
      blocks.push(tb);
      y += tb.h + 12;
    }
    // 图片/附件/手写/图表等依赖本机附件或交互态的块不进入模板包
  }
  if (!blocks.length) throw new Error(`模板「${name}」没有可用内容（支持文字、待办、表格、代码块）`);
  let id = String(raw.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
  if (!id) id = `tpl_${name.replace(/[^\w\u4e00-\u9fa5]+/g, "").slice(0, 12) || index}`;
  return {
    format: "inknote-template",
    version: 1,
    id,
    name,
    icon: /^(text|todo|table|code|file|notebook|template|image|chart)$/.test(String(raw.icon || "")) ? raw.icon : "template",
    desc: String(raw.desc || raw.description || "").trim().slice(0, 120),
    blocks,
  };
}

/** 模板 → 可插入页面的块：重新生成唯一 id，按顺序排好 y */
export function instantiateTemplate(tpl) {
  const out = JSON.parse(JSON.stringify(tpl?.blocks || []));
  let y = 0;
  for (const b of out) {
    b.id = uid("b");
    b.x = Number.isFinite(Number(b.x)) ? Number(b.x) : 0;
    b.y = Number.isFinite(Number(y)) ? y : 0;
    if (b.type === "table") b.y = y;
    y = Number(b.y) + Number(b.h || (b.type === "todo" ? 46 + (b.items?.length || 0) * 28 : b.type === "text" ? estimateTextHeight(b.html || "", b.w || 680) + 12 : 160)) + 14;
    if (!Number.isFinite(b.x)) b.x = 0;
  }
  return out;
}

/* ---------------- 包解析 / 应用 ---------------- */

export function parsePackText(text) {
  let rawText = String(text || "").trim();
  if (!rawText) throw new Error("内容是空的");
  if (rawText.startsWith(SHARE_PREFIX)) {
    rawText = decodeShareCode(rawText);
    rawText = JSON.stringify(rawText);
  }
  if (rawText.length > MAX_PACK_TEXT) throw new Error("包内容过大（上限约 320KB）");
  let raw;
  try { raw = JSON.parse(rawText); } catch { throw new Error("不是有效的 JSON 文件/分享码"); }
  return parsePackObject(raw);
}

export function parsePackObject(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("包内容格式不正确");
  const fmt = String(raw.format || "").toLowerCase();
  const themes = [];
  const templates = [];
  const pushThemes = (arr) => {
    if (!Array.isArray(arr)) throw new Error("themes 应为数组");
    for (let i = 0; i < arr.length; i++) themes.push(sanitizeTheme(arr[i], themes.length));
  };
  const pushTemplates = (arr) => {
    if (!Array.isArray(arr)) throw new Error("templates 应为数组");
    for (let i = 0; i < arr.length; i++) templates.push(sanitizeTemplate(arr[i], templates.length));
  };
  if (fmt === "inknote-theme") themes.push(sanitizeTheme(raw, 0));
  else if (fmt === "inknote-template" || fmt === "inknote-tpl") templates.push(sanitizeTemplate(raw, 0));
  else if (fmt === "inknote-tplpack" || fmt === "inknote-tpl-pack" || fmt === "inknote-template-pack") {
    if (!Array.isArray(raw.templates)) throw new Error("模板包缺少 templates 数组");
    pushTemplates(raw.templates);
  } else if (fmt === "inknote-pack") {
    if (raw.themes != null) pushThemes(raw.themes);
    if (raw.templates != null) pushTemplates(raw.templates);
  } else if (!fmt) {
    // 容错：没写 format 时按结构猜测
    if (raw.light || raw.dark) themes.push(sanitizeTheme(raw, 0));
    else if (Array.isArray(raw.templates)) pushTemplates(raw.templates);
    else if (Array.isArray(raw.blocks)) templates.push(sanitizeTemplate(raw, 0));
    else throw new Error("无法识别的包（缺少 format 字段）");
  } else {
    throw new Error(`不支持的包格式：${fmt}（支持 inktheme / inktpl / inkpack）`);
  }
  if (themes.length > MAX_THEMES) throw new Error(`主题数量超过上限 ${MAX_THEMES}`);
  if (templates.length > MAX_TEMPLATES) throw new Error(`模板数量超过上限 ${MAX_TEMPLATES}`);
  if (!themes.length && !templates.length) throw new Error("这个包里没有主题或模板");
  return {
    format: "inknote-pack",
    version: 1,
    name: String(raw.name || "").trim().slice(0, 48),
    author: String(raw.author || "").trim().slice(0, 40),
    themes,
    templates,
  };
}

/** 把解析后的包写入设置；返回导入摘要 */
export function applyPack(parsed) {
  const p = ensurePrefs();
  const addedThemes = [];
  for (const t of parsed.themes || []) {
    const i = p.themeLibrary.findIndex((x) => x.id === t.id);
    if (i >= 0) p.themeLibrary[i] = t; else p.themeLibrary.push(t);
    addedThemes.push(t);
  }
  const addedTemplates = [];
  for (const t of parsed.templates || []) {
    let id = t.id;
    let k = 1;
    while (p.customTemplates.some((x) => x.id === id && x.name !== t.name)) id = `${t.id}-${++k}`;
    const tpl = { ...t, id };
    const i = p.customTemplates.findIndex((x) => x.id === tpl.id);
    if (i >= 0) p.customTemplates[i] = tpl; else p.customTemplates.push(tpl);
    addedTemplates.push(tpl);
  }
  if (addedThemes.length) {
    p.customThemeId = addedThemes[addedThemes.length - 1].id;
    // 立刻应用当前浅/深模式下的新主题
    if (S.db) applyTheme(S.db.prefs.theme || "light");
  }
  markDirty();
  return {
    themeCount: addedThemes.length,
    templateCount: addedTemplates.length,
    themeNames: addedThemes.map((x) => x.name),
    templateNames: addedTemplates.map((x) => x.name),
  };
}

export function summaryText(sum, prefix = "已导入") {
  const parts = [];
  if (sum.themeCount) parts.push(`主题「${sum.themeNames.join("、")}」`);
  if (sum.templateCount) parts.push(`${sum.templateCount} 个模板（${sum.templateNames.slice(0, 3).join("、")}${sum.templateCount > 3 ? "…" : ""}）`);
  return `${prefix}：${parts.join(" + ")}`;
}

/* ---------------- 主题选择 / 删除 ---------------- */

export function setActiveCustomTheme(id) {
  const p = ensurePrefs();
  p.customThemeId = id && p.themeLibrary.some((t) => t.id === id) ? id : "";
  if (S.db) applyTheme(S.db.prefs.theme || "light");
  markDirty();
}

export function removeActiveCustomTheme() {
  const p = ensurePrefs();
  const id = p.customThemeId;
  if (!id) return null;
  p.themeLibrary = p.themeLibrary.filter((t) => t.id !== id);
  p.customThemeId = "";
  if (S.db) applyTheme(S.db.prefs.theme || "light");
  markDirty();
  return id;
}

/* ---------------- 导出 ---------------- */

function safeFileName(s) {
  return String(s || "墨云笔记包").replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 50) || "墨云笔记包";
}

export function currentThemeSnapshot(name = "我的主题") {
  // 先清掉正在应用的自定义变量，读到的才是内置（或当前实际）调色板，便于用户改色二次创作
  const html = document.documentElement;
  const saveVars = {};
  for (const v of Object.values(THEME_TOKENS)) saveVars[v] = html.style.getPropertyValue(v);
  for (const v of Object.values(THEME_TOKENS)) html.style.removeProperty(v);
  const light = readComputedPalette("light");
  const dark = readComputedPalette("dark");
  for (const [v, val] of Object.entries(saveVars)) if (val) html.style.setProperty(v, val);
  return sanitizeTheme({
    format: "inknote-theme", version: 1,
    id: "theme-" + Date.now().toString(36),
    name, author: "", description: "由墨云笔记当前界面导出，可改色后作为主题包分享",
    light, dark,
  }, 0);
}

export function activeOrCurrentTheme() {
  const t = activeCustomTheme(prefs());
  if (t) return { ...t };
  return currentThemeSnapshot("我的主题");
}

export async function exportThemePackFile() {
  try {
    const p = ensurePrefs();
    const t = activeCustomTheme(p);
    const theme = t ? { ...t, format: "inknote-theme", version: 1 } : currentThemeSnapshot("我的主题");
    const path = await api.pickSave({
      defaultPath: `${safeFileName(theme.name)}.inktheme.json`,
      filters: [{ name: "墨云主题包", extensions: ["json"] }],
    });
    if (!path) return false;
    await api.writeTextFile(path, JSON.stringify(theme, null, 2) + "\n");
    toast(`已导出主题包：${theme.name}`, "ok");
    return true;
  } catch (e) {
    toast(`导出主题包失败：${e?.message || e}`, "err");
    return false;
  }
}

export function buildExportPack({ includeTheme = true, includeTemplates = true } = {}) {
  const p = ensurePrefs();
  const pack = {
    format: "inknote-pack",
    version: 1,
    name: "我的墨云主题模板包",
    author: "",
    exportedAt: new Date().toISOString(),
    themes: [],
    templates: [],
  };
  if (includeTheme) {
    const t = activeCustomTheme(p);
    if (t) pack.themes.push({ ...t, format: "inknote-theme", version: 1 });
  }
  if (includeTemplates) {
    pack.templates = p.customTemplates.map((t) => ({ ...t, format: "inknote-template", version: 1 }));
  }
  if (!pack.themes.length && !pack.templates.length) return null;
  return pack;
}

export async function exportCustomPackFile() {
  const pack = buildExportPack();
  if (!pack) {
    toast("还没有可导出的内容：先在模板库「保存当前页为模板」或导入/启用一个自定义主题", "err");
    return false;
  }
  try {
    const path = await api.pickSave({
      defaultPath: `墨云主题模板包.inkpack.json`,
      filters: [{ name: "墨云组合包（主题+模板）", extensions: ["json"] }],
    });
    if (!path) return false;
    await api.writeTextFile(path, JSON.stringify(pack, null, 2) + "\n");
    toast(`已导出：${pack.themes.length} 个主题、${pack.templates.length} 个模板`, "ok");
    return true;
  } catch (e) {
    toast(`导出失败：${e?.message || e}`, "err");
    return false;
  }
}

/* ---------------- 剪贴板 / 弹窗流程 ---------------- */

async function copyPlain(text) {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; } } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.left = "-9999px";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return !!ok;
  } catch { return false; }
}

function shareCodeModal({ title, intro, code, onImport }) {
  openModal({
    title,
    wide: true,
    body: `<p class="set-desc">${esc(intro)}</p>
      <textarea id="pack-code-box" class="pack-code-box" rows="7" spellcheck="false" placeholder="在这里粘贴分享码（INKNOTE-PACK1:…）">${code ? esc(code) : ""}</textarea>
      ${onImport ? `<div class="set-actions" style="margin-top:10px"><button class="btn primary" id="pack-code-import">${icon("import")}从这段分享码导入</button><span class="pack-hint">支持主题包、模板包与组合包，会先校验再应用</span></div>` : ""}`,
    foot: code
      ? `<button class="btn" id="pack-code-copy">复制分享码</button><button class="btn primary" data-k="cancel">完成</button>`
      : `<button class="btn primary" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      const box = body.querySelector("#pack-code-box");
      const copyBtn = foot.querySelector("#pack-code-copy");
      if (copyBtn) copyBtn.onclick = async () => {
        const ok = await copyPlain(box.value.trim());
        toast(ok ? "分享码已复制，发给朋友粘贴到「导入分享码」即可" : "复制失败，请手动全选复制", ok ? "ok" : "err");
      };
      const imp = body.querySelector("#pack-code-import");
      if (imp) imp.onclick = () => {
        try {
          const parsed = parsePackText(box.value);
          const sum = applyPack(parsed);
          closeModal();
          toast(summaryText(sum), "ok");
          onImport?.(sum);
        } catch (e) {
          toast(`导入失败：${e?.message || e}`, "err");
        }
      };
      setTimeout(() => box.focus(), 50);
    },
  });
}

export function showThemeShareCode() {
  const p = ensurePrefs();
  const t = activeCustomTheme(p) || currentThemeSnapshot("我的主题");
  const code = encodeShareCode({ ...t, format: "inknote-theme", version: 1 });
  shareCodeModal({
    title: "主题分享码",
    intro: activeCustomTheme(p)
      ? `把下面这串分享码发给朋友，粘贴到「设置 → 外观 → 导入分享码」即可得到同一套「${t.name}」。`
      : "当前是内置主题：这串分享码是内置配色的快照，别人导入后会得到同名自定义主题；想改色可先「导出当前主题包」。",
    code,
    onImport: null,
  });
}

export function showPackShareCode() {
  const pack = buildExportPack();
  if (!pack) {
    toast("还没有可分享的内容：先保存自定义模板或启用自定义主题", "err");
    return;
  }
  const code = encodeShareCode(pack);
  shareCodeModal({
    title: "主题 / 模板分享码",
    intro: `包含 ${pack.themes.length} 个主题、${pack.templates.length} 个模板。朋友在「模板库 → 导入分享码」或「设置 → 外观 → 导入分享码」粘贴即可一键导入。`,
    code,
    onImport: null,
  });
}

/** 通用「导入分享码」弹窗：两者入口共用 */
export function showImportCodeModal(onDone) {
  shareCodeModal({
    title: "导入分享码",
    intro: "粘贴别人发来的分享码（INKNOTE-PACK1:… 开头），支持主题包、模板包、组合包。也可以在「导入包…」里直接选 .inktheme.json / .inktpl.json / .inkpack.json 文件。",
    code: "",
    onImport: (sum) => onDone?.(sum),
  });
}

/** 通用「导入包文件」流程（文件选择 → 解析 → 应用） */
export async function importPackFromFile(onDone) {
  try {
    const path = await api.pickFile({
      filters: [{ name: "墨云主题 / 模板包", extensions: ["json"] }],
    });
    if (!path) return null;
    const text = await api.readTextFile(path);
    const parsed = parsePackText(text);
    const sum = applyPack(parsed);
    toast(summaryText(sum), "ok");
    onDone?.(sum);
    return sum;
  } catch (e) {
    toast(`导入失败：${e?.message || e}`, "err");
    return null;
  }
}

/* ---------------- 模板：保存当前页 / 删除 ---------------- */

/** 把当前页面转成可保存的模板（跳过图片/附件/手写/图表等） */
export function pageToTemplateData(name, page = currentPage()) {
  if (!page) throw new Error("当前没有页面");
  const blocks = [];
  let skipped = 0;
  let y = 0;
  for (const b of page.blocks || []) {
    const width = Math.max(120, Math.min(960, Number(b.w) || 680));
    if (b.type === "text") {
      const html = sanitizePackHtml(b.html || "");
      blocks.push({ type: "text", x: 0, y, w: width, html });
      y += estimateTextHeight(html, width) + 12;
    } else if (b.type === "todo") {
      const items = (b.items || []).map((it) => ({ text: String(it.text || "").slice(0, 200), done: !!it.done })).slice(0, 60);
      const h = 46 + items.length * 28;
      blocks.push({ type: "todo", x: 0, y, w: width, h, items });
      y += h + 12;
    } else if (b.type === "code") {
      const code = String(b.code || "").slice(0, 8000);
      const h = Math.max(100, Math.min(480, 70 + code.split("\n").length * 20));
      blocks.push({ type: "code", x: 0, y, w: width, h, lang: String(b.lang || "代码").slice(0, 24), code });
      y += h + 12;
    } else if (b.type === "table") {
      const tb = cleanTableBlock(b, "", y);
      if (tb) { blocks.push(tb); y += tb.h + 12; } else skipped++;
    } else skipped++;
  }
  if (!blocks.length) throw new Error("当前页面里没有可保存为模板的内容（支持文字、待办、表格、代码块）");
  const tpl = sanitizeTemplate({
    format: "inknote-template", version: 1,
    name: String(name || page.title || "我的模板").slice(0, 40),
    desc: `来自页面「${String(page.title || "无标题").slice(0, 30)}」`,
    icon: "template",
    blocks,
  }, ensurePrefs().customTemplates.length);
  // id 用名称派生，重名保存时覆盖同名旧模板
  let id = `user-${tpl.name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 28)}`;
  if (!/[a-z0-9]/.test(id)) id = `user-${Date.now().toString(36)}`;
  return { ...tpl, id };
}

export async function saveCurrentPageAsTemplate(onDone) {
  const page = currentPage();
  if (!page) { toast("当前没有页面", "err"); return null; }
  const name = await promptModal("保存为模板", page.title && page.title !== "无标题页面" ? page.title : "", "给这个模板起个名字（如：周报）");
  if (!name) return null;
  try {
    const tpl = pageToTemplateData(name, page);
    const p = ensurePrefs();
    const i = p.customTemplates.findIndex((x) => x.id === tpl.id || x.name === tpl.name);
    if (i >= 0) p.customTemplates[i] = tpl; else p.customTemplates.push(tpl);
    markDirty();
    toast(`已保存模板「${tpl.name}」到「我的模板」`, "ok");
    onDone?.(tpl);
    return tpl;
  } catch (e) {
    toast(`保存失败：${e?.message || e}`, "err");
    return null;
  }
}

export async function deleteCustomTemplate(id, onDone) {
  const p = ensurePrefs();
  const t = p.customTemplates.find((x) => x.id === id);
  if (!t) return;
  const yes = await confirmModal("删除模板", `确定删除自定义模板「${esc(t.name)}」吗？<br><span class="set-desc">不会影响已经用它创建的页面。</span>`, "删除", true);
  if (!yes) { onDone?.(); return; }
  p.customTemplates = p.customTemplates.filter((x) => x.id !== id);
  markDirty();
  toast(`已删除模板「${t.name}」`, "ok");
  onDone?.();
}

/** 数字 1..N 模板包示例（供模板库空状态提示文案用） */
export const PACK_ACCEPT_TEXT = "支持 .inktheme.json（主题）、.inktpl.json（模板）、.inktplpack.json（模板包）、.inkpack.json（主题+模板组合包）与 INKNOTE-PACK1: 分享码";
