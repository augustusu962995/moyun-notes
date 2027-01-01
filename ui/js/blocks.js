/* 自由画布：内容块的渲染、拖拽、缩放、编辑 */

import { S, currentPage, markDirty, pushUndo, pushUndoGrouped, emit, touchPage } from "./store.js";
import { $, icon, esc, clamp, debounce, toast, showMenu, menuJustClosed, openModal, closeModal, stripHtml, suggestTitle } from "./util.js";
import * as api from "./api.js";
import * as rf from "./richfmt.js";
import { renderTableBlock, renderChartSvg, tableSelectedRange, reparseEmbeddedTable, tableBlockFromData } from "./table.js";
import { renderGridBlock, gridCommand, makeGrid } from "./grid.js";
import { startWatch, stopWatch, isWatching, resolveOpenPath } from "./external.js";
import { renderPageList, renderPanel } from "./ui.js";
import * as Ink from "./ink.js";
import { renderTagBar, bindTagBar, openTagPicker } from "./tags.js";

const BLOCK_DEFAULTS = {
  text: {},
  todo: { w: 560 },
  code: { w: 600 },
  table: { w: 720, h: 320 },
  grid: { w: 640 },
  image: { w: 420 },
  file: { w: 150, h: 128 },
  ink: { w: 520, h: 240 },
  chart: { w: 520, h: 300 },
  doc: { w: 150, h: 128 },
  combo: { w: 460 },
};

const assetCache = new Map();
/* 图片 / 附件插入后自动生成的「说明文字」空块：不单独占撤销帧，失焦自动收起时也不留撤销帧，
   这样粘贴一张图后按一次 Ctrl+Z 就能直接撤回整张图（而不是只撤掉说明空块，看起来像没反应）。 */
const companionIds = new Set();
/* 最近一次块操作（拖动/点击块）的时间，用来抑制紧接着双击空白误建新块 */
let lastBlockActionAt = 0;
/* 最近一次“按下发生在某个块里面”的时间。
   本地表格切 sheet 会当场重建 DOM，等 click 派发时 target 已脱离文档，
   closest('.block') 会失效——用按下时记录的状态兜底，避免误建文字块。 */
let lastBlockPointerDownAt = 0;
export async function assetUrl(asset) {
  if (!asset) return "";
  if (assetCache.has(asset)) return assetCache.get(asset);
  try {
    const url = await api.assetData(asset);
    assetCache.set(asset, url);
    return url;
  } catch {
    return "";
  }
}

/* ---------- 文字块内嵌图片（data-asset）：显示用 blob: 地址，落盘只存资产名 ---------- */
const inlineBlobCache = new Map();

/** 资产名 → 可直接放进 <img src> 的 blob: 地址（大图 base64 不在 DOM/保存数据里重复出现） */
export function blobUrlForAsset(asset) {
  if (!asset) return Promise.resolve("");
  if (inlineBlobCache.has(asset)) return inlineBlobCache.get(asset);
  const p = (async () => {
    try {
      const dataUrl = await api.assetData(asset);
      if (!dataUrl) return "";
      try {
        const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(dataUrl);
        if (!m) return dataUrl;
        const mime = m[1] || "application/octet-stream";
        let blob;
        if (m[2]) {
          const bin = atob(m[3].replace(/\s+/g, ""));
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          blob = new Blob([bytes], { type: mime });
        } else {
          blob = new Blob([decodeURIComponent(m[3])], { type: mime });
        }
        return URL.createObjectURL(blob);
      } catch {
        return dataUrl;
      }
    } catch {
      return "";
    }
  })();
  inlineBlobCache.set(asset, p);
  return p;
}

/** 把块里 <img data-asset="..."> 的图片地址解析出来（渲染 / 失焦重建后调用） */
export function hydrateInlineAssets(root) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("img[data-asset]").forEach((img) => {
    const asset = img.getAttribute("data-asset");
    if (!asset) return;
    const cur = img.getAttribute("src") || "";
    if (cur && !cur.startsWith("data:")) return; // 已有 blob / 普通地址，不重复加载
    blobUrlForAsset(asset).then((url) => {
      if (url && img.isConnected && img.getAttribute("data-asset") === asset) img.src = url;
    });
  });
}

/** 读取编辑器内容用于落盘：内嵌图片只保留 data-asset，不把 blob:/data: 地址写进数据 */
export function readEditorHtml(ed) {
  if (!ed) return "";
  if (!ed.querySelector || !ed.querySelector("img[data-asset]")) return ed.innerHTML;
  const c = ed.cloneNode(true);
  c.querySelectorAll("img[data-asset]").forEach((img) => img.removeAttribute("src"));
  return c.innerHTML;
}

/** 粘贴/拖入到文字块里的 data:image 图片：异步搬到 assets/，改成 data-asset 引用。
 *  避免截图以 base64 形式写进主数据文件（几 MB 的 base64 会让每次保存 / 镜像都卡顿）。 */
function queueLiftInlineImages(ed, b) {
  if (!api.isTauri || ed.__liftingInline) return;
  if (!ed.querySelector || !ed.querySelector('img[src^="data:image/"]')) return;
  ed.__liftingInline = true;
  (async () => {
    const imgs = [...ed.querySelectorAll('img[src^="data:image/"]')];
    let any = false;
    for (const img of imgs) {
      const src = img.getAttribute("src") || "";
      const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(src);
      if (!m) continue;
      const sub = m[1].toLowerCase().split("/")[1] || "png";
      const ext = sub === "jpeg" ? "jpg" : sub === "svg+xml" ? "svg" : sub.replace(/[^a-z0-9]/g, "") || "png";
      try {
        const asset = await api.storeAssetB64(`paste.${ext}`, m[2]);
        if (!asset || !img.isConnected) continue;
        img.setAttribute("data-asset", asset);
        const blob = await blobUrlForAsset(asset);
        if (blob) img.src = blob; else img.removeAttribute("src");
        any = true;
      } catch {}
    }
    if (any) {
      b.html = readEditorHtml(ed);
      markDirty();
    }
  })().catch(() => {}).finally(() => { ed.__liftingInline = false; });
}

/* ---------------- 画布渲染 ---------------- */

// 供表格块头部按钮调用（避免循环依赖）
if (typeof window !== "undefined") {
  window.__toggleExpand = (id) => toggleExpandBlock(id);
  window.__autoTitle = () => maybeAutoTitle();
}

/* 块尺寸变化（字号/内容增减）后重新撑高纸张。
   已取消顶部抓手，不再需要同步手柄宽度与抬升量。 */
let blockObserver = null;

function observeBlocks() {
  if (!window.ResizeObserver) return;
  blockObserver ||= new ResizeObserver(() => growSheet());
  document.querySelectorAll("#blocks .block").forEach((el) => {
    blockObserver.unobserve(el);
    blockObserver.observe(el);
  });
}

/** 是否处于「流式（单列线性）」布局：手机端恒为流式；桌面端可在工具栏切换 */
export function isFlowLayout() {
  try {
    return document.body?.dataset?.layout === "flow" || window.matchMedia("(max-width: 640px)").matches;
  } catch { return false; }
}

/** 切换桌面端布局：flow = 流式线性视图（竖排、全宽、不可拖拽缩放）；canvas = 自由画布（白板） */
export function setLayout(mode) {
  const flow = mode === "flow";
  if (flow) document.body.dataset.layout = "flow";
  else delete document.body.dataset.layout;
  if (S.db?.prefs) { S.db.prefs.layout = flow ? "flow" : "canvas"; markDirty(); }
  if (flow) {
    S.zoom = 1;
    const w = $("#canvas-world"); if (w) w.style.transform = "";
    const zl = $("#zoom-label"); if (zl) zl.textContent = "100%";
  }
  renderCanvas();
  const sc = $("#canvas-scroll"); if (sc) sc.scrollTop = 0;
  growSheet();
  const btn = $("#btn-layout"); if (btn) btn.classList.toggle("is-on", flow);
  return flow;
}

export function renderCanvas() {
  const page = currentPage();
  if (!page) {
    // 切到空分区：把上一个页面的内容清掉，别让它残留在画布上
    const t = $("#page-title");
    if (t && document.activeElement !== t) t.value = "";
    const meta = $("#page-meta");
    if (meta) meta.innerHTML = "";
    const box = $("#blocks");
    if (box) box.innerHTML = `<div class="canvas-empty">这个分区还没有页面<br><span>点左上角「+」新建一个</span></div>`;
    if (typeof growSheet === "function") growSheet();
    return;
  }
  const titleEl = $("#page-title");
  if (document.activeElement !== titleEl) titleEl.value = page.title || "";
  const tags = (page.tags || []).map((t) => `#${t}`).join("  ");
  $("#page-meta").innerHTML = `<span>更新于 ${new Date(page.updated || Date.now()).toLocaleString("zh-CN")}</span>${tags ? `<span>${esc(tags)}</span>` : ""}<span>${(page.blocks || []).length} 个内容块</span>`;

  const box = $("#blocks");
  box.innerHTML = "";
  // 页面变窄（窗口缩放、换设备）时只在渲染层收窄，绝不改写数据里的宽度
  const scrollW = (document.getElementById("canvas-scroll")?.clientWidth || 0) - 24;
  const avail = scrollW > 0 ? Math.min(box.clientWidth || scrollW, scrollW) : box.clientWidth || 0;
  // 流式视图按画布上的空间顺序（先上后下、先左后右）竖排，阅读顺序与白板上看到的一致
  const ordered = isFlowLayout()
    ? [...(page.blocks || [])].sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0))
    : (page.blocks || []);
  for (const b of ordered) {
    const el = renderBlock(b);
    if (b.group) { el.dataset.group = b.group; el.classList.add("is-grouped"); }
    if (avail && b.w && b.w > avail) {
      el.style.width = `${avail}px`;
      if ((b.x || 0) + avail > avail) el.style.left = "0px";
    } else if (avail && b.w && (b.x || 0) + b.w > avail) {
      el.style.left = `${Math.max(0, avail - b.w)}px`;
    }
    box.appendChild(el);
  }
  observeBlocks();
  $("#sheet-hint").style.display = (page.blocks || []).length ? "none" : "block";
  // 在线表格的单元格也跟随默认文字格式（默认 14px、宋体）
  const d = S.db?.prefs?.defaults || {};
  const sheet = $("#sheet");
  const defFont = String(d.fontFamily || "SimSun").replace(/["'<>;]/g, "");
  sheet.style.setProperty("--note-font", `"${defFont}",SimSun,"宋体",serif`);
  sheet.style.setProperty("--note-size", `${Number(d.fontSize) || 14}px`);
  sheet.style.setProperty("--note-line", String(d.lineHeight || 1.6));
  updateStatus();
  growSheet();
  try { updateSelBar(); } catch {}
}

export function updateStatus() {
  const page = currentPage();
  const n = page?.blocks?.length || 0;
  $("#st-blocks").textContent = `${n} 个内容块`;
  $("#st-page").textContent = page ? `${page.title}` : "";
}

/* 附件卡片收起尺寸：关闭预览后一律收成这个"小文件夹" */
const MINI_CARD_W = 104;
const MINI_CARD_H = 82;

/* 桌面版文件卡片网格：新增文件找空位、拖动吸附网格、右键一键把散乱卡片排整齐。
   只管小卡片（preview 关闭的 file/doc），正在预览的大块保持原样。 */
const FILE_GRID_GAP = 22;
const FILE_GRID_COLS = 4;

function miniFileBlocks() {
  const page = currentPage();
  return ((page?.blocks) || []).filter((b) => (b.type === "file" || b.type === "doc") && !b.preview);
}

/** 网格几何：原点跟随当前最小 x/y，拖动与整理共用，避免基准漂移 */
function fileGridGeom() {
  const files = miniFileBlocks();
  return {
    baseX: files.length ? Math.min(...files.map((b) => b.x || 0)) : 0,
    baseY: files.length ? Math.min(...files.map((b) => b.y || 0)) : 0,
    stepX: MINI_CARD_W + FILE_GRID_GAP,
    stepY: MINI_CARD_H + FILE_GRID_GAP,
  };
}
function fileSlotXY(col, row, g) {
  return { x: g.baseX + col * g.stepX, y: g.baseY + row * g.stepY };
}
/** 两张小卡片是否实质重叠（留 8px 容差，边界贴边不算压住） */
function fileOverlaps(a, b) {
  return Math.abs((a.x || 0) - (b.x || 0)) < MINI_CARD_W - 8
    && Math.abs((a.y || 0) - (b.y || 0)) < MINI_CARD_H - 8;
}
/** 从指定格向外找第一个不与 others 重叠的空位 */
function nearestFreeFileSlot(col, row, g, others) {
  for (let r = 0; r < 16; r++) {
    for (let dc = -r; dc <= r; dc++) {
      for (let dr = -r; dr <= r; dr++) {
        if (Math.max(Math.abs(dc), Math.abs(dr)) !== r) continue;
        const c = col + dc, rr = row + dr;
        if (c < 0 || rr < 0) continue;
        const pos = fileSlotXY(c, rr, g);
        if (!others.some((o) => fileOverlaps(o, pos))) return pos;
      }
    }
  }
  return null;
}

/** 新增附件时按现有卡片的网格基准找第一个空位，不再堆到同一列或压在旧卡片上 */
function nextFileSpot() {
  const files = miniFileBlocks();
  if (!files.length) return { x: 0, y: 0 };
  const g = fileGridGeom();
  const slot = (x, y) =>
    `${Math.round(((x || 0) - g.baseX) / g.stepX)},${Math.round(((y || 0) - g.baseY) / g.stepY)}`;
  const taken = new Set(files.map((b) => slot(b.x, b.y)));
  for (let i = 0; i < 400; i++) {
    const pos = fileSlotXY(i % FILE_GRID_COLS, Math.floor(i / FILE_GRID_COLS), g);
    if (!taken.has(slot(pos.x, pos.y))) return pos;
  }
  return nextSpot();
}

/** 右键菜单：把当前页所有小文件卡片按原顺序排成整齐网格 */
export function arrangeFilesGrid() {
  const files = miniFileBlocks();
  if (files.length < 2) return files.length;
  pushUndo();
  files.sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0));
  const g = fileGridGeom();
  files.forEach((b, i) => {
    const pos = fileSlotXY(i % FILE_GRID_COLS, Math.floor(i / FILE_GRID_COLS), g);
    b.x = pos.x;
    b.y = pos.y;
    b.w = MINI_CARD_W;
    b.h = MINI_CARD_H;
  });
  markDirty();
  renderCanvas();
  growSheet();
  return files.length;
}

function compactMiniBlock(b, mini) {
  if (!mini) return;
  // 关闭预览 = 无条件收成小卡片。手动缩放过（b.resized）也一样，
  // 之前那个豁免会让放大过的文件块关掉预览后依然占一大块画布。
  // 收起前记住用户调过的尺寸，重新开启预览时还给他
  if ((b.w || 0) > MINI_CARD_W + 20 && (b.h || 0) > MINI_CARD_H + 20) b._cardSize = { w: b.w, h: b.h };
  if (b.w !== MINI_CARD_W || b.h !== MINI_CARD_H) {
    b.w = MINI_CARD_W;
    b.h = MINI_CARD_H;
    b.autoSized = true;
    markDirty();
  }
}

function hasPreviewData(b) {
  if (b.type === "table") return (b.sheets || []).length > 0;
  if (b.type === "doc") return !!b.html;
  return false;
}

function previewEnabled(b) {
  return b.preview !== false && hasPreviewData(b);
}

function blockEl(b, inner) {
  const el = document.createElement("div");
  el.className = `block b-${b.type}`;
  el.dataset.id = b.id;
  el.dataset.type = b.type;
  el.style.left = `${b.x || 0}px`;
  el.style.top = `${b.y || 0}px`;
  if (b.w) el.style.width = `${b.w}px`;
  if (b.h) el.style.height = `${b.h}px`;
  // 缩放：四边与四角全部等比锁定宽高比，不再用小圆球
  const edges = ["n", "s", "e", "w"]
    .map((d) => `<div class="block-edge" data-dir="${d}" title="拖动边线等比缩放"></div>`)
    .join("");
  const corners = ["nw", "ne", "sw", "se"]
    .map((d) => `<div class="block-corner" data-dir="${d}" title="拖动角等比缩放"></div>`)
    .join("");
  el.innerHTML = `${inner}${edges}${corners}`;
  return el;
}

function renderBlock(b) {
  switch (b.type) {
    case "text": return renderText(b);
    case "todo": return renderTodo(b);
    case "code": return renderCode(b);
    case "table": return renderTable(b);
    case "grid": return renderGrid(b);
    case "image": return renderImage(b);
    case "file": return renderFile(b);
    case "ink": return renderInk(b);
    case "chart": return renderChart(b);
    case "doc": return renderDoc(b);
    case "combo": return renderCombo(b);
    default: return renderText({ ...b, type: "text", html: "" });
  }
}

/* ---------------- 文本 ---------------- */

/* 文本里的 http(s) 网址自动变成可点击链接（不在 <a>/<code>/<pre> 内匹配） */
const URL_TEXT_RE = /https?:\/\/[^\s<>"'，。；：！？、（）【】《》「」“”‘’]+/g;
function trimUrlTail(u) {
  let s = u;
  while (/[.,;:!?)\]}'"”’]$/.test(s)) s = s.slice(0, -1);
  return s;
}
function makeExtLink(url) {
  const a = document.createElement("a");
  a.className = "ext-link";
  a.setAttribute("href", url);
  a.setAttribute("target", "_blank");
  a.setAttribute("rel", "noopener noreferrer");
  a.setAttribute("title", `点击打开：${url}`);
  a.textContent = url;
  return a;
}

export function decorate(html) {
  const d = document.createElement("div");
  d.innerHTML = rf.sanitizeHtml(html || "");
  const pushPlain = (frag, text) => {
    if (!text) return;
    if (!/\[\[|#[\w\u4e00-\u9fa5]/.test(text)) { frag.appendChild(document.createTextNode(text)); return; }
    const tmp = document.createElement("span");
    tmp.innerHTML = esc(text)
      .replace(/\[\[([^\]\n]{1,40})\]\]/g, (_, name) => `<span class="pg-link" data-page="${esc(name)}">${esc(name)}</span>`)
      .replace(/(^|[\s(（])#([\w\u4e00-\u9fa5-]{1,20})/g, (_, pre, tag) => `${pre}<span class="tag">#${esc(tag)}</span>`);
    while (tmp.firstChild) frag.appendChild(tmp.firstChild);
  };
  const buildFrag = (text) => {
    const frag = document.createDocumentFragment();
    let last = 0;
    URL_TEXT_RE.lastIndex = 0;
    let m;
    while ((m = URL_TEXT_RE.exec(text))) {
      const url = trimUrlTail(m[0]);
      if (!url) continue;
      pushPlain(frag, text.slice(last, m.index));
      frag.appendChild(makeExtLink(url));
      last = m.index + url.length;
      URL_TEXT_RE.lastIndex = last;
    }
    pushPlain(frag, text.slice(last));
    return frag;
  };
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        const text = child.nodeValue;
        if (!/\[\[|#[\w\u4e00-\u9fa5]|https?:\/\//.test(text)) continue;
        child.replaceWith(buildFrag(text));
      } else if (child.nodeType === 1 && !/^(A|CODE|PRE)$/.test(child.tagName)) {
        walk(child);
      }
    }
  };
  walk(d);
  return d.innerHTML;
}

const TS_MARK_RE = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;
function tsMarkToSec(ts) {
  const parts = String(ts).split(":").map((n) => Number(n) || 0);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}
/** 把逐字稿里行首/行中的 [mm:ss] 时间戳包成可点的 .audio-ts（仅带 audioAsset 的录音逐字稿块渲染） */
function decorateAudioTimestamps(html) {
  const d = document.createElement("div");
  d.innerHTML = html || "";
  const walk = (node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        const text = child.nodeValue;
        if (!/\[\d{1,2}:\d{2}/.test(text)) continue;
        const frag = document.createElement("span");
        frag.innerHTML = esc(text).replace(TS_MARK_RE, (_, ts) => `<span class="audio-ts" data-ts="${tsMarkToSec(ts)}" title="点击从 ${ts} 开始回听录音">[${ts}]</span>`);
        child.replaceWith(...frag.childNodes);
      } else if (child.nodeType === 1 && !/^(A|CODE|PRE)$/.test(child.tagName) && !child.classList?.contains("audio-ts")) {
        walk(child);
      }
    }
  };
  walk(d);
  return d.innerHTML;
}

function renderText(b) {
  const d = S.db?.prefs?.defaults || {};
  // 默认文字：14px、宋体（SimSun）；块里显式设置过字体/字号则按块的来
  const safeFont = String(b.fontFamily || d.fontFamily || "SimSun").replace(/["'<>;]/g, "");
  const fontSize = Number(b.size) || Number(d.fontSize) || 14;
  const style = [
    `font-family:'${safeFont}',SimSun,'宋体',serif`,
    `font-size:${fontSize}px`,
    b.lineHeight ? `line-height:${Number(b.lineHeight) || 1.6}` : "",
    b.bold ? "font-weight:600" : "",
  ].filter(Boolean).join(";");
  let bodyHtml = decorate(b.html || "");
  if (b.audioAsset) bodyHtml = decorateAudioTimestamps(bodyHtml);
  const el = blockEl(b, `${renderTagBar(b)}<div class="b-text" contenteditable="true" spellcheck="false" data-ph="点击输入文字…" style="${style}">${bodyHtml}</div>`);
  if (b.h) el.classList.add("sized-h");
  if (b.tagDone && Array.isArray(b.tags) && b.tags.includes("待办")) el.classList.add("is-tagdone");
  const ed = el.querySelector(".b-text");
  bindTagBar(el, b);
  bindTextEditor(ed, b, el);
  hydrateInlineAssets(ed);
  return el;
}

/** 文本编辑器绑定：普通文字块与复合块的说明文字共用。
 *  keepEmpty=true 时，空文字不自动删块（复合块下面还挂着附件，不能因为文字为空就消失）。 */
function bindTextEditor(ed, b, el, keepEmpty = false) {
  ed.addEventListener("focus", () => { S.editingBlock = b.id; el.classList.add("is-active", "is-editing"); el.classList.remove("is-object"); });
  // 打字/删字/输入法上屏前压一帧撤销快照（连续输入按 800ms 停顿分组）；Ctrl+Z 走应用级撤销
  ed.addEventListener("beforeinput", (e) => {
    if (e.inputType && /^history(Undo|Redo)$/.test(e.inputType)) return;
    pushUndoGrouped(`text:${b.id}`);
  });
  ed.addEventListener("input", () => {
    b.html = readEditorHtml(ed);
    scheduleTextSync();
    queueLiftInlineImages(ed, b);
  });
  ed.addEventListener("blur", () => {
    // 正在点顶部格式栏（字体/颜色/加粗…）：此时 blur 会重建 DOM、把选区变成孤儿节点，
    // 表现为「选中文字编辑格式会闪跳」。保护窗口内只同步数据，不重建 DOM。
    if (Date.now() < (window.__fmtBusyUntil || 0)) {
      b.html = readEditorHtml(ed);
      markDirty();
      return;
    }
    S.editingBlock = null;
    el.classList.remove("is-editing");
    // 手机端流式布局里「点空白新建」出的空块保留下来：OneNote 式连续点空白可以铺出多个空白段落，
    // 输入文字后再点空白也能继续加；桌面端仍保持空块失焦自动收起。
    const keepFreshBlank = !!b.fresh && b.type === "text" && window.matchMedia("(max-width: 640px)").matches;
    // 块可能刚在粘贴时被就地升级成 combo（文字+附件）——这类块即使文字为空也不能删，
    // 否则「空文字块 Ctrl+V 文件」会因重建 DOM 触发的失焦把刚升级的块误删。
    if (!keepEmpty && !keepFreshBlank && b.type !== "combo" && (!b.html || !b.html.replace(/<br\s*\/?>/g, "").replace(/<[^>]+>/g, "").trim())) {
      // 没有输入任何内容的空块，失焦后自动收起（和 OneNote 一样不留空白框）。
      // 只摘掉这个块自己，不做整页重绘——否则会把刚点出来的新块焦点一起冲掉。
      const page = currentPage();
      if (page && page.blocks.length > 1) {
        const companion = companionIds.has(b.id);
        companionIds.delete(b.id);
        if (!companion) pushUndo(page); // 普通空块先留一帧：撤销时能把刚收起的空块恢复回来；附带说明块不留帧
        page.blocks = page.blocks.filter((x) => x.id !== b.id);
        if (S.selBlock === b.id) S.selBlock = null;
        markDirty();
        const kill = () => document.querySelector(`.block[data-id="${b.id}"]`)?.remove();
        kill();
        setTimeout(() => { kill(); growSheet(); }, 0);
        return;
      }
    }
    // 只保留纯文本标签，[[链接]] 与 #标签 在失焦后转成富文本外观
    b.html = normalizeHtml(readEditorHtml(ed));
    ed.innerHTML = decorate(b.html);
    hydrateInlineAssets(ed);
    syncTagsFromText(b);
    markDirty();
    renderPageList();
  });
  ed.addEventListener("paste", (e) => {
    // 粘贴（文字 / 图片 / 富文本）前先压一帧撤销快照：即使浏览器默认粘贴或挂图路径不触发 beforeinput，
    // Ctrl+Z 也能一次撤回这次粘贴。
    pushUndoGrouped(`paste:${b.id}:${Date.now()}`, 0);
    const cd = e.clipboardData || window.clipboardData;
    const types = Array.from(cd?.types || []);
    // 图片 / 文件 / 富文本（含表格）交给浏览器原样粘贴：文字、表格、图片可以混排
    if (types.some((t) => t === "Files" || t.startsWith("image/"))) return;
    if (cd?.getData("text/html")) return;
    e.preventDefault();
    const plain = cd?.getData("text/plain") || "";
    // 只粘贴了网址（一行一个或多个）：直接生成可点击链接，而不是死文本
    const lines = plain.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const pureUrl = (u) => /^https?:\/\/[^\s]+$/i.test(u);
    if (lines.length && lines.every(pureUrl)) {
      const html = lines.map((u) => `<a class="ext-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="点击打开：${esc(u)}">${esc(u)}</a>`).join("<br>");
      let ok = false;
      try { ok = document.execCommand("insertHTML", false, html); } catch {}
      if (ok) return;
    }
    document.execCommand("insertText", false, plain);
  });
  ed.addEventListener("click", (e) => {
    const ats = e.target.closest(".audio-ts");
    if (ats) {
      e.preventDefault();
      openAudioAtTimestamp(b, Number(ats.dataset.ts) || 0);
      return;
    }
    const link = e.target.closest(".pg-link");
    if (link) {
      e.preventDefault();
      emit("open-link", link.dataset.page);
    }
  });
  el.addEventListener("pointerdown", (e) => {
    selectBlock(b.id);
  });
}

/** 内容变化后：标题还是空的就自动起一个（用户手动改过的不动） */
export function maybeAutoTitle() {
  const page = currentPage();
  if (!page) return;
  const t = (page.title || "").trim();
  if (t && t !== "无标题页面") return;            // 已有标题，尊重用户
  // 从首个文字块抽取（短到 2 个字也算，手机上随手记一句话也能变成标题）。
  // 待办/代码块/表格也纳入，避免第一块非文本时完全不生成标题。
  const texts = (page.blocks || [])
    .map((x) => {
      if (x.type === "text" || x.type === "combo") return stripHtml(x.html || "");
      if (x.type === "todo") return (x.items || []).map((i) => i.text || "").filter(Boolean).join(" ");
      if (x.type === "code") return x.code || "";
      return "";
    })
    .filter((s) => s.trim().length >= 2);
  if (!texts.length) return;
  const title = suggestTitle(texts);
  if (!title || title.length < 2) return;
  page.title = title;
  page.titleAuto = true;
  markDirty();
  // 更新页头与列表，不重绘画布（避免打断输入）：带 autoTitle 标记，页面事件处理里会跳过 renderCanvas
  const input = document.getElementById("page-title");
  if (input && document.activeElement !== input) input.value = title;
  emit("page", { opts: { autoTitle: true } });
  emit("structure");
}

// 立即记录编辑，只有面板渲染与标题推断可以延后。
function scheduleTextSync() {
  markDirty();
  refreshTextUi();
}
const refreshTextUi = debounce(() => {
  if (S.panelOpen) renderPanel(); // 右侧面板收起时不必每次输入都重建标签/反链/统计 DOM
  maybeAutoTitle();
  growSheet();
}, 500);

function normalizeHtml(html) {
  const d = document.createElement("div");
  d.innerHTML = rf.sanitizeHtml(String(html || "").replace(/\u200b/g, ""));
  // 链接 span 还原成 [[名称]]，标签 span 还原成 #标签
  d.querySelectorAll(".pg-link").forEach((s) => s.replaceWith(document.createTextNode(`[[${s.dataset.page}]]`)));
  d.querySelectorAll(".tag").forEach((s) => s.replaceWith(document.createTextNode(s.textContent)));
  // 录音时间戳 [mm:ss] 的点击样式只是渲染层效果，保存/失焦时还原成纯文本
  d.querySelectorAll(".audio-ts").forEach((s) => s.replaceWith(document.createTextNode(s.textContent)));
  return d.innerHTML;
}

function syncTagsFromText(b) {
  const page = currentPage();
  if (!page) return;
  const plain = b.html.replace(/<[^>]+>/g, " ");
  const found = [...plain.matchAll(/(^|[\s(（])#([\w\u4e00-\u9fa5-]{1,20})/g)].map((m) => m[2]);
  if (!found.length) return;
  page.tags = page.tags || [];
  let changed = false;
  for (const t of found) if (!page.tags.includes(t)) { page.tags.push(t); changed = true; }
  if (changed) { renderPanel(); renderSidebarTags(); }
}

function renderSidebarTags() {
  /* 标签变化时右侧面板已刷新，页面列表里的标签也需要更新 */
  renderPageList();
}

/* ---------------- 待办 ---------------- */

function renderTodo(b) {
  b.items ||= [];
  const inner = `${renderTagBar(b)}<div class="b-todo">${b.items
    .map(
      (it, i) => `<div class="todo-item ${it.done ? "done" : ""}" data-i="${i}">
        <div class="todo-box">${icon("check")}</div>
        <div class="todo-text" contenteditable="true" data-ph="待办事项">${esc(it.text)}</div>
        <button class="icon-btn todo-del">${icon("close")}</button>
      </div>`
    )
    .join("")}<div class="todo-add">+ 添加待办</div></div>`;
  const el = blockEl(b, inner);
  if (b.h) el.classList.add("sized-h");
  if (b.tagDone && Array.isArray(b.tags) && b.tags.includes("待办")) el.classList.add("is-tagdone");
  bindTagBar(el, b);
  el.querySelectorAll(".todo-item").forEach((row) => {
    const i = Number(row.dataset.i);
    row.querySelector(".todo-box").onclick = () => {
      pushUndo();
      b.items[i].done = !b.items[i].done;
      markDirty();
      const itemEl = row;
      itemEl.classList.toggle("done", b.items[i].done);
    };
    const textEl = row.querySelector(".todo-text");
    textEl.addEventListener("beforeinput", (e) => {
      if (e.inputType && /^history(Undo|Redo)$/.test(e.inputType)) return;
      pushUndoGrouped(`todo:${b.id}:${i}`);
    });
    textEl.addEventListener("input", () => { b.items[i].text = textEl.textContent; scheduleTextSync(); });
    textEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); pushUndo(); b.items.splice(i + 1, 0, { text: "", done: false }); markDirty(); renderCanvas(); focusTodoItem(b.id, i + 1); }
    });
    row.querySelector(".todo-del").onclick = () => {
      pushUndo();
      b.items.splice(i, 1);
      markDirty();
      renderCanvas();
    };
  });
  el.querySelector(".todo-add").onclick = () => {
    pushUndo();
    b.items.push({ text: "", done: false });
    markDirty();
    renderCanvas();
    focusTodoItem(b.id, b.items.length - 1);
  };
  el.addEventListener("pointerdown", (e) => {
    if (e.target.closest("[contenteditable]")) return;
    selectBlock(b.id);
  });
  return el;
}

function focusTodoItem(blockId, index) {
  const el = document.querySelector(`.block[data-id="${blockId}"] .todo-item[data-i="${index}"] .todo-text`);
  if (el) { el.focus(); }
}

/* ---------------- 代码 ---------------- */

function renderCode(b) {
  const el = blockEl(
    b,
    `<div class="b-code"><div class="code-head"><span>${esc(b.lang || "代码")}</span><span>${(b.code || "").split("\n").length} 行</span></div><pre contenteditable="true" spellcheck="false">${esc(b.code || "")}</pre></div>`
  );
  const pre = el.querySelector("pre");
  pre.addEventListener("beforeinput", (e) => {
    if (e.inputType && /^history(Undo|Redo)$/.test(e.inputType)) return;
    pushUndoGrouped(`code:${b.id}`);
  });
  pre.addEventListener("input", () => {
    b.code = pre.textContent;
    scheduleTextSync();
  });
  el.addEventListener("pointerdown", (e) => {
    selectBlock(b.id);
  });
  return el;
}

/* ---------------- 图片 / 附件 ---------------- */

function renderImage(b) {
  const el = blockEl(b, `<img alt="${esc(b.caption || "")}" src="data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==" /><div class="img-cap" contenteditable="true" data-ph="添加说明">${esc(b.caption || "")}</div>`);
  const img = el.querySelector("img");
  img.draggable = false; // 浏览器自带的图片拖拽会打断方块的拖动
  if (b.dataUrl) img.src = b.dataUrl;
  else assetUrl(b.asset).then((u) => { if (u) img.src = u; });
  img.onload = () => {
    if (!b.h && img.naturalWidth) {
      b.h = Math.round((b.w * img.naturalHeight) / img.naturalWidth);
      el.style.height = `${b.h}px`;
      img.style.height = `${b.h}px`;
      img.style.objectFit = "cover";
    }
  };
  const capEl = el.querySelector(".img-cap");
  capEl.addEventListener("beforeinput", (e) => {
    if (e.inputType && /^history(Undo|Redo)$/.test(e.inputType)) return;
    pushUndoGrouped(`cap:${b.id}`);
  });
  capEl.addEventListener("input", (e) => { b.caption = e.target.textContent; scheduleTextSync(); });
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

function renderFile(b) {
  compactMiniBlock(b, true);
  const el = blockEl(
    b,
    miniBlockHtml(b)
  );
  bindMiniPreview(b, el);
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

/* ---------------- 复合块：文字 + 图片 / 文件 / 任意附件 ---------------- */

const COMBO_KIND_EXT = {
  image: ["png", "jpg", "jpeg", "gif", "webp", "bmp"],
  table: ["xlsx", "xls", "xlsm", "ods", "csv", "tsv"],
  doc: ["docx"],
};

function comboKindOf(name = "") {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (COMBO_KIND_EXT.image.includes(ext)) return "image";
  if (COMBO_KIND_EXT.table.includes(ext)) return "table";
  if (COMBO_KIND_EXT.doc.includes(ext)) return "doc";
  return "file";
}

/** 把一个本地路径 / File 转成复合块条目；和主程序插入文件的分流规则保持一致 */
export async function comboItemFrom(source, fromPath = true) {
  const name = fromPath ? (source.split(/[\\/]/).pop() || source) : (source.name || "未命名文件");
  const ext = (name.split(".").pop() || "").toLowerCase();
  const kind = comboKindOf(name);
  try {
    if (kind === "table") {
      const data = fromPath ? await api.importTable(source) : await api.importTableBytes(name, source);
      const item = { kind: "table", name, ...tableBlockFromData(data, { mode: "embed" }) };
      try {
        const meta = fromPath ? await api.importAsset(source) : await api.importAssetFile(source);
        item.asset = meta.asset;
      } catch {}
      return item;
    }
    const meta = fromPath ? await api.importAsset(source) : await api.importAssetFile(source);
    const base = { kind, asset: meta.asset, name: meta.name || name, size: meta.size || source.size || 0 };
    if (kind === "image") {
      // 有资产文件时不再把 base64 副本写进数据（渲染时按 asset 异步取图）
      if (!meta.asset) base.dataUrl = meta.data_url || "";
      base.caption = "";
    } else if (kind === "doc") {
      try {
        const doc = await api.readDocx(await api.assetPath(meta.asset));
        base.html = doc.html;
        base.plain = doc.plain;
        base.source = { path: fromPath ? source : "", asset: meta.asset, ext };
      } catch {}
    }
    return base;
  } catch (err) {
    throw new Error(`「${name}」导入失败：${String(err)}`);
  }
}

/** 供拖放 / 粘贴调用：把一批文件挂到指定块里。
 *  普通文字块会就地升级成「文字 + 附件」块——用户正在写字时 Ctrl+V / 拖入文件，
 *  文件直接挂在文字下面，不需要先去点什么专门的按钮。 */
export async function addComboItems(id, sources, fromPath = true) {
  let b = findBlock(id);
  if (!b || (b.type !== "combo" && b.type !== "text")) return false;
  // 记住焦点是否本来就在这块里——挂载后 DOM 会重建，需要把焦点还给文字区，方便连续粘贴。
  const wasFocused = !!document.activeElement?.closest?.(`.block[data-id="${id}"]`);
  pushUndo();
  if (b.type === "text") {
    b.type = "combo";
    b.items = [];
    if (!b.w || b.w < 240) b.w = 460;
    markDirty();
    renderCanvas();
    b = findBlock(id) || b;
  }
  b.items ||= [];
  let ok = 0;
  for (const src of sources) {
    try { b.items.push(await comboItemFrom(src, fromPath)); ok++; }
    catch (e) { toast(String(e), "err"); }
  }
  if (ok) {
    markDirty();
    renderCanvas();
    growSheet();
    if (wasFocused) {
      const ed = document.querySelector(`.block[data-id="${id}"] .combo-text`);
      ed?.focus();
      if (ed && getSelection()?.anchorNode === null) {
        const r = document.createRange();
        r.selectNodeContents(ed);
        r.collapse(false);
        const s = getSelection();
        s.removeAllRanges();
        s.addRange(r);
      }
    }
    toast(`已把 ${ok} 个文件挂到这段文字下面`, "ok");
  }
  return ok > 0;
}

export async function pickComboItems(id) {
  const paths = await api.pickFile({ multiple: true, filters: [{ name: "所有文件", extensions: ["*"] }] });
  const list = Array.isArray(paths) ? paths : paths ? [paths] : [];
  if (list.length) await addComboItems(id, list, true);
}

/** 把页面上已有的文件 / 图片 / 表格 / Word 块，直接转成复合块条目挂进去。
 *  这些块本来就已导入过 asset，不需要重新读文件，所以纯同步即可。
 *  cut=true 时把源块从页面移除（相当于「剪切」到图文块里）。 */
export function addComboItemsFromBlocks(targetId, srcIds, cut = false) {
  const page = currentPage();
  const target = findBlock(targetId);
  if (!page || !target || (target.type !== "combo" && target.type !== "text")) return false;
  const ids = [...new Set(srcIds || [])].filter((id) => id && id !== targetId);
  if (!ids.length) return false;
  const items = [];
  for (const id of ids) {
    const b = page.blocks.find((x) => x.id === id);
    if (!b) continue;
    if (b.type === "combo" || b.type === "text") continue; // 文字内容不转成附件
    if (["image", "table", "doc", "file"].includes(b.type)) {
      const it = { ...b, kind: b.type };
      delete it.id; delete it.x; delete it.y; delete it.type;
      delete it.w; delete it.h;
      items.push(it);
    }
  }
  if (!items.length) return false;
  pushUndo();
  if (target.type === "text") {
    target.type = "combo";
    target.items = [];
    if (!target.w || target.w < 240) target.w = 460;
  }
  target.items ||= [];
  target.items.push(...items);
  if (cut) page.blocks = page.blocks.filter((b) => !ids.includes(b.id));
  markDirty();
  renderCanvas();
  growSheet();
  toast(`已把 ${items.length} 个文件挂进这段文字${cut ? "（原块已移走）" : ""}`, "ok");
  return true;
}

function comboItemHtml(it, i) {
  const name = esc(it.name || (it.kind === "image" ? "图片" : "附件"));
  if (it.kind === "image") {
    const src = esc(it.dataUrl || "");
    return `<div class="combo-item combo-img" data-i="${i}" title="双击查看大图；右键 / ⋯ 可另存为、复制">
      <img src="${src}" data-asset="${esc(it.asset || "")}" alt="${name}" draggable="false" />
      <span class="combo-item-name">${name}</span>
      <button class="combo-item-more" title="更多：另存为 / 复制附件 / 移除">${icon("more")}</button>
      <button class="combo-item-del" title="从本块移除">${icon("close")}</button>
    </div>`;
  }
  const badge = it.kind === "table"
    ? { letter: "X", color: "#217346", label: "表格" }
    : fileBadge(it.name || "", it.kind);
  return `<div class="combo-item" data-i="${i}" title="双击预览 / 打开；右键 / ⋯ 可另存为、复制">
    <svg class="combo-item-ico" viewBox="0 0 40 48" aria-hidden="true">
      <path d="M5 4a3 3 0 0 1 3-3h17l10 10v33a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z" fill="#fff" stroke="#c8cdd4"/>
      <path d="M25 1l10 10h-8a2 2 0 0 1-2-2z" fill="#dfe3e8"/>
      <rect x="1.5" y="22" width="26" height="20" rx="3" fill="${badge.color}"/>
      <text x="14.5" y="37" text-anchor="middle" font-size="13" font-weight="700" fill="#fff">${badge.letter}</text>
    </svg>
    <span class="combo-item-name">${name}</span>
    <button class="combo-item-more" title="更多：另存为 / 复制附件 / 移除">${icon("more")}</button>
    <button class="combo-item-del" title="从本块移除">${icon("close")}</button>
  </div>`;
}

/* ---------------- 附件另存为 / 复制 / 用系统程序打开 ----------------
   图文块里的附件项、附件卡片（file 块）、Word 预览（doc）共用。 */

const isAndroidPlatform = () => document.documentElement.dataset.platform === "android";

function safeFileName(name, fallback = "附件") {
  const s = String(name || "").replace(/[\\/:*?"<>|\r\n]/g, "_").trim();
  return s || fallback;
}

/** 另存为：桌面走原生保存框（内嵌原件原样复制）；浏览器调试环境退化为下载 */
export async function saveAssetAs(asset, name, dataUrl = "") {
  const base = safeFileName(name, "附件");
  try {
    if (api.isTauri && typeof api.pickSave === "function") {
      const path = await api.pickSave({ defaultPath: base });
      if (!path) return false;
      if (asset) await api.copyAssetOut(asset, path);
      else if (dataUrl) throw new Error("这个旧附件没有独立文件，暂无法另存");
      else throw new Error("找不到附件文件");
      toast(`已另存为「${String(path).split(/[\\/]/).pop()}」`, "ok");
      return true;
    }
    const url = asset ? await assetUrl(asset) : dataUrl;
    if (!url) throw new Error("找不到附件内容");
    const a = document.createElement("a");
    a.href = url;
    a.download = base;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast(`已开始下载「${base}」`, "ok");
    return true;
  } catch (e) {
    toast(`另存为失败：${String(e?.message || e)}`, "err");
    return false;
  }
}

/** 复制附件：Windows 下把内嵌原件放进系统剪贴板（CF_HDROP），可在资源管理器 / 聊天窗口直接粘贴 */
export async function copyAssetClipboard(asset, name) {
  if (isAndroidPlatform()) {
    toast("手机端暂不支持复制附件文件，请用「另存为」或「用系统程序打开」", "err");
    return false;
  }
  if (!asset) { toast("找不到附件文件", "err"); return false; }
  if (!api.isTauri) { toast("浏览器预览模式不支持复制附件", "err"); return false; }
  try {
    await api.copyAssetToClipboard(asset, name);
    toast(`已复制「${name || "附件"}」，可直接粘贴到文件夹或聊天窗口`, "ok");
    return true;
  } catch (e) {
    toast(`复制附件失败：${String(e?.message || e)}`, "err");
    return false;
  }
}

async function openAssetWithSystem(asset) {
  try {
    if (!asset) throw new Error("找不到附件文件");
    const path = await api.assetPath(asset);
    if (!path) throw new Error("找不到附件文件");
    await api.openExternal(path);
  } catch (e) {
    toast(String(e?.message || e), "err");
  }
}

function removeComboItem(b, i) {
  if (!b?.items?.[i]) return;
  pushUndo();
  b.items.splice(i, 1);
  markDirty();
  renderCanvas();
  growSheet();
}

/** 图文块里单个附件的右键 / ⋯ 菜单 */
function comboItemMenu(b, i, x, y) {
  const it = b?.items?.[i];
  if (!it) return;
  const nm = it.name || (it.kind === "image" ? "图片" : "附件");
  const items = [];
  if (it.asset || it.dataUrl) {
    items.push({ label: it.kind === "image" ? "图片另存为…" : "另存为…", icon: "download", run: () => saveAssetAs(it.asset, nm, it.dataUrl) });
  }
  if (it.asset && !isAndroidPlatform()) {
    items.push({ label: "复制附件", icon: "copy", run: () => copyAssetClipboard(it.asset, nm) });
  }
  if (it.kind === "file" && it.asset) {
    items.push({ label: "用系统程序打开", icon: "file", run: () => openAssetWithSystem(it.asset) });
  }
  if (items.length) items.push("-");
  items.push({ label: "从本块移除", icon: "trash", danger: true, run: () => removeComboItem(b, i) });
  showMenu(x, y, items);
}

/* ---------------- 文字 + 附件块：布局（文字上/下/左/右 × 附件网格/横排/竖排） ---------------- */
export const COMBO_POS = [
  ["top", "文字在上，附件在下"],
  ["bottom", "文字在下，附件在上"],
  ["left", "文字在左，附件在右"],
  ["right", "文字在右，附件在左"],
];
export const COMBO_FLOWS = [
  ["grid", "附件网格排列"],
  ["row", "附件横排一行"],
  ["col", "附件竖排一列"],
];
const comboPos = (b) => (COMBO_POS.some(([v]) => v === b?.layout) ? b.layout : "top");
const comboFlow = (b) => (COMBO_FLOWS.some(([v]) => v === b?.itemsFlow) ? b.itemsFlow : "grid");

function setComboLayout(b, el, pos, flow) {
  b.layout = pos;
  b.itemsFlow = flow;
  if (el) {
    el.dataset.pos = pos;
    el.dataset.flow = flow;
  }
  markDirty();
  growSheet();
}

function comboLayoutMenu(b, el, x, y) {
  const pos = comboPos(b), flow = comboFlow(b);
  const items = COMBO_POS.map(([v, label]) => ({
    label, dot: pos === v, run: () => { pushUndo(); setComboLayout(b, el, v, flow); },
  }));
  items.push("-");
  COMBO_FLOWS.forEach(([v, label]) => items.push({
    label, dot: flow === v, run: () => { pushUndo(); setComboLayout(b, el, pos, v); },
  }));
  showMenu(x, y, items);
}

function renderCombo(b) {
  b.items ||= [];
  const safeFont = String(b.fontFamily || "").replace(/["'<>;]/g, "");
  const dd = S.db?.prefs?.defaults || {};
  const style = [
    `font-family:'${String(b.fontFamily || dd.fontFamily || "SimSun").replace(/["'<>;]/g, "")}',SimSun,'宋体',serif`,
    `font-size:${Number(b.size) || Number(dd.fontSize) || 14}px`,
    b.lineHeight ? `line-height:${Number(b.lineHeight) || 1.6}` : "",
    b.bold ? "font-weight:600" : "",
  ].filter(Boolean).join(";");
  const el = blockEl(
    b,
    `<div class="combo-host${b.items.length ? "" : " no-items"}" data-pos="${comboPos(b)}" data-flow="${comboFlow(b)}">
      <div class="combo-top">
        <span class="combo-tag">文字 + 附件</span>
        <span class="combo-tools">
          <button class="icon-btn combo-layout" title="布局：文字与附件的位置（上 / 下 / 左 / 右）、附件排列（网格 / 横排 / 竖排）">${icon("layout")}</button>
          <button class="icon-btn combo-add" title="添加文件 / 图片（可多选）">${icon("plus")}</button>
        </span>
      </div>
      <div class="combo-body">
        <div class="b-text combo-text" contenteditable="true" spellcheck="false" data-ph="写点文字…然后直接 Ctrl+V 粘贴文件，或拖进来" style="${style}">${decorate(b.html || "")}</div>
        <div class="combo-items">${b.items.map(comboItemHtml).join("")}</div>
      </div>
      <div class="combo-empty">在这里 Ctrl+V 粘贴或拖入图片、文件、表格，它们会和文字一起移动</div>
    </div>`
  );
  el.classList.add("combo-host-block");
  if (b.h) el.classList.add("sized-h");
  bindTextEditor(el.querySelector(".combo-text"), b, el, true);
  hydrateInlineAssets(el.querySelector(".combo-text"));
  el.querySelector(".combo-layout").addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    comboLayoutMenu(b, el.querySelector(".combo-host"), r.left, r.bottom + 4);
  });
  el.querySelector(".combo-add").addEventListener("click", (e) => {
    e.stopPropagation();
    pickComboItems(b.id).catch((err) => toast(String(err), "err"));
  });
  el.querySelectorAll(".combo-item").forEach((card) => {
    const i = Number(card.dataset.i);
    const it = b.items[i];
    if (!it) return;
    card.querySelector(".combo-item-del").addEventListener("click", (e) => {
      e.stopPropagation();
      removeComboItem(b, i);
    });
    card.querySelector(".combo-item-more")?.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      comboItemMenu(b, i, r.left, r.bottom + 4);
    });
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      comboItemMenu(b, i, e.clientX, e.clientY);
    });
    card.addEventListener("dblclick", (e) => {
      e.stopPropagation();
      if (e.target.closest(".combo-item-more, .combo-item-del")) return;
      openComboItem(b, it);
    });
    const img = card.querySelector("img[data-asset]");
    if (img && !it.dataUrl) assetUrl(it.asset).then((u) => { if (u) img.src = u; });
  });
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

async function openComboItem(b, it) {
  const nm = it.name || (it.kind === "image" ? "图片" : "附件");
  const canSave = !!(it.asset || it.dataUrl);
  const canCopy = !!(it.asset && !isAndroidPlatform());
  const extraButtons =
    (canSave ? `<button class="btn" data-k="saveas">另存为…</button>` : "") +
    (canCopy ? `<button class="btn" data-k="copy">复制附件</button>` : "");
  const bindExtra = (foot) => {
    foot.querySelector('[data-k="saveas"]')?.addEventListener("click", () => saveAssetAs(it.asset, nm, it.dataUrl));
    foot.querySelector('[data-k="copy"]')?.addEventListener("click", () => copyAssetClipboard(it.asset, nm));
  };
  if (it.kind === "image") {
    let url = it.dataUrl && String(it.dataUrl).startsWith("data:") ? it.dataUrl : "";
    if (!url && it.asset) url = await assetUrl(it.asset);
    openModal({
      title: nm,
      wide: true,
      body: url
        ? `<div style="text-align:center"><img src="${esc(url)}" style="max-width:100%;max-height:70vh;object-fit:contain"/></div>`
        : `<div class="doc-empty">图片正在加载，稍后再双击查看。</div>`,
      foot: `<button class="btn" data-k="close">关闭</button>${extraButtons}`,
      onMount: (body, foot) => {
        foot.querySelector('[data-k="close"]').onclick = () => closeModal();
        bindExtra(foot);
      },
    });
    return;
  }
  if (it.kind === "table" && (it.sheets || []).length) {
    openModal({
      title: nm,
      wide: true,
      body: `<div class="combo-table-preview"></div>`,
      foot: `<button class="btn" data-k="close">关闭</button>${extraButtons}`,
      onMount: (body, foot) => {
        renderTableBlock({ ...it }, body.querySelector(".combo-table-preview"));
        foot.querySelector('[data-k="close"]').onclick = () => closeModal();
        bindExtra(foot);
      },
    });
    return;
  }
  const badge = fileBadge(it.name || "", it.kind);
  const body = it.html
    ? `<div class="doc-body doc-preview-modal">${it.html}</div>`
    : `<div class="doc-empty">${esc(nm || badge.label)}${it.size ? ` · ${fmtBytes(it.size)}` : ""}<br>这个文件没有可预览的内容，可在下方另存为、复制附件，或用系统程序打开。</div>`;
  openModal({
    title: nm || badge.label,
    wide: true,
    body,
    foot: `<button class="btn" data-k="close">关闭</button>${extraButtons}${it.asset ? `<button class="btn primary" data-k="open">用系统程序打开</button>` : ""}`,
    onMount: (bd, ft) => {
      ft.querySelector('[data-k="close"]').onclick = () => closeModal();
      bindExtra(ft);
      ft.querySelector('[data-k="open"]')?.addEventListener("click", () => openAssetWithSystem(it.asset));
    },
  });
}

function fmtBytes(n) {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

/* ---------------- 手写 ---------------- */

function renderInk(b) {
  // 带文字的拖动标签：画布整个是手写交互区，给一个明确的把手才能直接拖整块。
  // 不是空白小条——它写着块类型与用途，一看见就知道能拖。
  const el = blockEl(b, `<div class="block-dragtag" title="按住这里拖动整块（画布上按 Alt 也能拖）">✍ 手写 · 拖动移动</div><canvas tabindex="0"></canvas>`);
  const canvas = el.querySelector("canvas");
  const dpr = window.devicePixelRatio || 1;
  const w = b.w || 520, h = b.h || 240;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext("2d");
  b.strokes ||= [];

  const paint = () => Ink.paintAll(ctx, b, w, h, dpr);
  paint();

  // 工具条跟随：选中手写块时显示；颜色改动即时重绘当前块
  const placeBar = () => {
    if (S.selBlock === b.id) Ink.showInkBar(canvas, () => paint());
  };
  canvas.addEventListener("pointerdown", () => {
    selectBlock(b.id);
    setTimeout(placeBar, 0);
  });
  canvas.addEventListener("focus", placeBar);
  el.addEventListener("pointerdown", (e) => {
    if (!e.target.closest("canvas")) selectBlock(b.id);
  });

  let drawing = null;
  canvas.addEventListener("pointerdown", (e) => {
    if (S.inkMode === false) return;
    if (e.button !== 0) return;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    const st = Ink.penState();
    if (st.tool === "eraser") {
      // 橡皮：命中整笔删除
      const idx = Ink.hitStroke(b, x, y, 10);
      if (idx >= 0) { pushUndo(); b.strokes.splice(idx, 1); paint(); markDirty(); }
      return;
    }
    const pressure = Ink.pressureOf(e);
    drawing = {
      pts: [[x, y, pressure]],
      tool: st.tool,
      color: st.color,
      width: st.width,
    };
    b.strokes.push(drawing);
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!drawing) return;
    const r = canvas.getBoundingClientRect();
    drawing.pts.push([e.clientX - r.left, e.clientY - r.top, Ink.pressureOf(e)]);
    paint();
  });
  const end = () => {
    if (drawing) { markDirty(); drawing = null; }
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  el._inkRepaint = paint;
  return el;
}

/* 插入的表格 / 文档可以选择不预览：只留一个桌面图标样式的小卡片 */
/** 放大到整页 / 还原（按钮在块头部右上角） */
export function toggleExpandBlock(id) {
  const b = findBlock(id);
  if (!b) return;
  const view = document.getElementById("canvas");
  if (!b.expanded) {
    b._saved = { w: b.w || 640, h: b.h || 320, x: b.x || 0, y: b.y || 0 };
    const zoom = S.zoom || 1;
    const vw = (view?.clientWidth || 1200) - 48;
    const vh = (view?.clientHeight || 800) - 48;
    b.w = Math.max(520, Math.round(vw / zoom));
    b.h = Math.max(360, Math.round(vh / zoom));
    b.x = 24;
    b.y = 24;
    b.expanded = true;
  } else {
    const sv = b._saved || { w: 640, h: 320, x: 0, y: 0 };
    b.w = sv.w; b.h = sv.h; b.x = sv.x; b.y = sv.y;
    b.expanded = false;
    delete b._saved;
  }
  markDirty();
  renderCanvas();
}

/** 文件类型 → 图标字母与配色（对齐 Office / OneNote 的观感） */
function fileBadge(name = "", type = "") {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (type === "doc" || ext === "docx" || ext === "doc") return { letter: "W", color: "#2b579a", label: "Word" };
  if (ext === "xlsx" || ext === "xls" || ext === "csv") return { letter: "X", color: "#217346", label: "Excel" };
  if (ext === "pptx" || ext === "ppt") return { letter: "P", color: "#c43e1c", label: "PPT" };
  if (ext === "pdf") return { letter: "P", color: "#d93025", label: "PDF" };
  if (["mp3", "wav", "m4a", "aac", "ogg", "opus", "amr", "flac", "webm"].includes(ext)) return { letter: "♪", color: "#e0602b", label: "录音" };
  return { letter: "•", color: "#5f6b7a", label: "文件" };
}

function miniBlockHtml(b) {
  const badge = fileBadge(b.name || "", b.type);
  return `<div class="b-card" title="${esc(b.name || "")}（双击查看）">
    <svg class="b-card-ico" viewBox="0 0 40 48" aria-hidden="true">
      <path d="M5 4a3 3 0 0 1 3-3h17l10 10v33a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3z" fill="#fff" stroke="#c8cdd4"/>
      <path d="M25 1l10 10h-8a2 2 0 0 1-2-2z" fill="#dfe3e8"/>
      <rect x="1.5" y="22" width="26" height="20" rx="3" fill="${badge.color}"/>
      <text x="14.5" y="37" text-anchor="middle" font-size="13" font-weight="700" fill="#fff">${badge.letter}</text>
    </svg>
    <div class="b-card-name">${esc(b.name || badge.label)}</div>
  </div>`;
}
function bindMiniPreview(b, el) {
  const card = el.querySelector(".b-card");
  if (!card) return;
  card.addEventListener("dblclick", (e) => {
    e.stopPropagation();
    openFilePreview(b);
  });
}

const AUDIO_EXT = ["mp3", "wav", "m4a", "aac", "ogg", "opus", "amr", "flac"];

/** 录音 / 音频附件：弹窗里直接播放（录音纪要保存的音频卡片双击即可回听） */
function isAudioBlock(b) {
  const ext = String(b?.name || "").split(".").pop().toLowerCase();
  return AUDIO_EXT.includes(ext);
}

function fmtAudioClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

/** 逐字稿里点 [mm:ss]：打开对应录音的播放弹窗并跳到该时间点播放 */
function openAudioAtTimestamp(transcriptBlock, startAt) {
  const page = currentPage();
  const asset = transcriptBlock?.audioAsset;
  const target = (page?.blocks || []).find((x) => x.type === "file" && isAudioBlock(x) && (!asset || x.asset === asset));
  if (!target) { toast("找不到对应的录音文件（可能已删除）", "err"); return; }
  openAudioPreview(target, { startAt: Math.max(0, Number(startAt) || 0), autoPlay: true });
}

/** 音频回放弹窗：音频控件 + （有分段数据时）可点击的逐字稿时间轴；播放时高亮当前段 */
function openAudioPreview(b, opts = {}) {
  const name = b.name || "录音";
  const segs = (Array.isArray(b.segments) ? b.segments : [])
    .map((x) => ({ t: Math.max(0, Number(x?.t) || 0), text: String(x?.text || "").trim() }))
    .filter((x) => x.text);
  const startAt = Number.isFinite(Number(opts.startAt)) && opts.startAt !== null && opts.startAt !== undefined ? Math.max(0, Number(opts.startAt)) : null;
  const segHtml = segs.length
    ? `<div class="audio-timeline" id="file-audio-timeline" aria-label="逐字稿时间轴">${segs.map((s, i) => `<button type="button" class="audio-seg" data-i="${i}" data-t="${s.t}" title="从 ${fmtAudioClock(s.t)} 开始播放"><span class="audio-seg-t">${fmtAudioClock(s.t)}</span><span class="audio-seg-tx">${esc(s.text).replace(/\n/g, "<br>")}</span></button>`).join("")}</div>`
    : "";
  openModal({
    title: name,
    wide: segs.length > 0,
    body: `<div class="audio-preview" data-start="${startAt ?? ""}">
        <audio id="file-audio" controls preload="metadata" style="width:100%"></audio>
        <div class="audio-status" id="file-audio-status">正在载入录音…</div>
        ${segHtml}
      </div>`,
    foot: `<button class="btn" data-k="close">关闭</button>
           ${b.asset ? `<button class="btn" data-k="saveas">另存为…</button>` : ""}
           ${b.asset && !isAndroidPlatform() ? `<button class="btn" data-k="copy">复制附件</button>` : ""}`,
    onMount: (bd, ft) => {
      ft.querySelector('[data-k="close"]').onclick = () => closeModal();
      ft.querySelector('[data-k="saveas"]')?.addEventListener("click", () => saveAssetAs(b.asset, name));
      ft.querySelector('[data-k="copy"]')?.addEventListener("click", () => copyAssetClipboard(b.asset, name));
      const audio = bd.querySelector("#file-audio");
      const st = bd.querySelector("#file-audio-status");
      const rows = [...bd.querySelectorAll(".audio-seg")];
      let lastActive = -1;
      const idxAt = (t) => {
        let idx = -1;
        for (let i = 0; i < segs.length; i++) { if (segs[i].t <= t + 0.25) idx = i; else break; }
        return idx;
      };
      const setActive = (idx, scroll = false) => {
        rows.forEach((r, i) => { r.classList.toggle("is-on", i === idx); r.classList.toggle("is-past", idx >= 0 && i < idx); });
        if (scroll && idx >= 0 && rows[idx]) { try { rows[idx].scrollIntoView({ block: "nearest" }); } catch {} }
      };
      if (startAt != null && segs.length) { lastActive = idxAt(startAt); setActive(lastActive, true); }
      rows.forEach((row, i) => {
        row.onclick = () => {
          const t = Number(row.dataset.t) || 0;
          try { audio.currentTime = t + 0.01; } catch {}
          lastActive = i; setActive(i, true);
          const p = audio.play?.();
          if (p && p.catch) p.catch(() => {});
        };
      });
      audio.addEventListener("timeupdate", () => {
        if (!segs.length) return;
        const idx = idxAt(Number(audio.currentTime) || 0);
        if (idx !== lastActive) { lastActive = idx; setActive(idx, true); }
      });
      (async () => {
        try {
          const url = await blobUrlForAsset(b.asset);
          if (!bd.isConnected) return;
          if (!url) throw new Error("找不到录音文件");
          audio.src = url;
          let readyDone = false;
          const whenReady = () => {
            if (readyDone) return;
            readyDone = true;
            if (startAt != null && startAt > 0) {
              const max = Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(0, audio.duration - 0.05) : startAt;
              try { audio.currentTime = Math.min(startAt, max); } catch {}
              lastActive = idxAt(startAt); setActive(lastActive, true);
            }
            if (opts.autoPlay) {
              const p = audio.play?.();
              if (p && p.catch) p.catch(() => { st.textContent = `已定位到 ${fmtAudioClock(startAt || 0)}，点播放继续`; });
            }
          };
          audio.addEventListener("loadedmetadata", whenReady, { once: true });
          if (audio.readyState >= 1) whenReady();
          st.textContent = `${b.size ? `录音大小 ${fmtBytes(b.size)}` : "录音"}${segs.length ? " · 点下面任意一段从该时间开始播放" : "，点播放回听"}`;
        } catch (e) {
          st.textContent = `无法载入录音：${String(e?.message || e)}`;
        }
      })();
    },
  });
}

/** 卡片双击：弹窗里只读预览文件内容（不占画布） */
function openFilePreview(b) {
  if (isAudioBlock(b)) { openAudioPreview(b); return; }
  const badge = fileBadge(b.name || "", b.type);
  const nm = b.name || badge.label;
  if (b.type === "file") {
    // 普通附件（任意扩展名）：没有内容预览，提供另存为 / 复制附件 / 用系统程序打开
    openModal({
      title: nm,
      body: `<div class="doc-empty">${esc(nm)}${b.size ? ` · ${fmtBytes(b.size)}` : ""}<br>附件保存在笔记内部，可另存到电脑任意位置、复制文件到剪贴板，或用系统程序打开。</div>`,
      foot: `<button class="btn" data-k="close">关闭</button>
             ${b.asset ? `<button class="btn" data-k="saveas">另存为…</button>` : ""}
             ${b.asset && !isAndroidPlatform() ? `<button class="btn" data-k="copy">复制附件</button>` : ""}
             ${b.asset ? `<button class="btn primary" data-k="open">用系统程序打开</button>` : ""}`,
      onMount: (bd, ft) => {
        ft.querySelector('[data-k="close"]').onclick = () => closeModal();
        ft.querySelector('[data-k="saveas"]')?.addEventListener("click", () => saveAssetAs(b.asset, nm));
        ft.querySelector('[data-k="copy"]')?.addEventListener("click", () => copyAssetClipboard(b.asset, nm));
        ft.querySelector('[data-k="open"]')?.addEventListener("click", () => openAssetWithSystem(b.asset));
      },
    });
    return;
  }
  const body = b.html
    ? `<div class="doc-body doc-preview-modal">${b.html}</div>`
    : `<div class="doc-empty">这个文件还没有可预览的内容。<br>点下方「用 Word / WPS 打开」查看。</div>`;
  const hasPreviewTables = b.type === "doc" && /<table[\s>]/i.test(b.html || "");
  const docAsset = b.source?.asset || b.asset || "";
  openModal({
    title: nm,
    wide: true,
    body,
    foot: `<button class="btn" data-k="close">关闭</button>
           ${docAsset ? `<button class="btn" data-k="saveas">另存为…</button>` : ""}
           ${docAsset && !isAndroidPlatform() ? `<button class="btn" data-k="copy">复制附件</button>` : ""}
           ${hasPreviewTables ? `<button class="btn" data-k="togrid">表格转为在线表格</button>` : ""}
           <button class="btn primary" data-k="open">用 Word / WPS 打开</button>`,
    onMount: (bd, ft) => {
      ft.querySelector('[data-k="close"]').onclick = () => closeModal();
      ft.querySelector('[data-k="saveas"]')?.addEventListener("click", () => saveAssetAs(docAsset, nm));
      ft.querySelector('[data-k="copy"]')?.addEventListener("click", () => copyAssetClipboard(docAsset, nm));
      ft.querySelector('[data-k="togrid"]')?.addEventListener("click", () => {
        const res = convertDocTablesFlow(b);
        if (res?.grids?.length) closeModal();
      });
      ft.querySelector('[data-k="open"]').onclick = () => {
        openDocExternal(b, document.querySelector(`.block[data-id="${b.id}"]`));
      };
    },
  });
}

/* ---------------- Word 预览里的表格 → 在线表格（含单元格内嵌套表） ---------------- */

const DOC_GRID_MAX_ROWS = 300, DOC_GRID_MAX_COLS = 40, DOC_GRID_MAX_DEPTH = 3;

/** 把一个 HTML <table> 元素转成在线表格结构（含单元格里的嵌套表 → { text, table }，最多 3 层） */
export function htmlTableToGrid(tableEl, depth = 0) {
  if (!tableEl) return null;
  const trs = [];
  for (const c of Array.from(tableEl.children || [])) {
    const tag = (c.tagName || "").toLowerCase();
    if (tag === "tr") trs.push(c);
    else if (["thead", "tbody", "tfoot"].includes(tag)) {
      for (const x of Array.from(c.children || [])) if ((x.tagName || "").toLowerCase() === "tr") trs.push(x);
    }
  }
  const rows = [];
  let firstRowTh = false;
  for (const tr of trs) {
    if (rows.length >= DOC_GRID_MAX_ROWS) break;
    const cellEls = Array.from(tr.children || []).filter((x) => ["td", "th"].includes((x.tagName || "").toLowerCase()));
    if (!cellEls.length) continue;
    if (rows.length === 0) firstRowTh = cellEls.every((x) => (x.tagName || "").toLowerCase() === "th");
    const row = [];
    for (const cell of cellEls) {
      if (row.length >= DOC_GRID_MAX_COLS) break;
      const sub = cell.querySelector ? cell.querySelector("table") : null;
      const clone = cell.cloneNode(true);
      clone.querySelectorAll("table").forEach((t) => t.remove());
      let text = (clone.textContent || "").replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      if (sub && depth + 1 < DOC_GRID_MAX_DEPTH) {
        const g = htmlTableToGrid(sub, depth + 1);
        if (g && g.rows.length) {
          row.push({ text: text.slice(0, 2000), table: { rows: g.rows, cols: g.cols, headerRow: false, widths: [], heights: [], pad: "s" } });
          continue;
        }
      }
      if (sub) {
        const flat = (sub.textContent || "").replace(/[ \t\r\n]+/g, " ").trim();
        if (flat) text = [text, flat].filter(Boolean).join(" ");
      }
      row.push(text.slice(0, 2000));
    }
    if (row.length) rows.push(row);
  }
  if (!rows.length) return null;
  const cellEmpty = (c) => typeof c === "string" && !c.trim();
  while (rows.length > 1 && rows[rows.length - 1].every(cellEmpty)) rows.pop();
  let cols = Math.max(1, ...rows.map((r) => r.length));
  let lastCol = cols - 1;
  const colEmpty = (c) => rows.every((r) => cellEmpty(r[c]));
  while (lastCol > 0 && colEmpty(lastCol)) lastCol--;
  cols = lastCol + 1;
  for (const r of rows) {
    while (r.length < cols) r.push("");
    r.length = cols;
  }
  return { rows, cols, headerRow: firstRowTh };
}

/** 把 Word(.docx) 预览里的所有表格转成在线表格块，插在文档块正下方；返回 { grids, skipped } */
export function docTablesToGrids(b) {
  const page = currentPage();
  if (!page || !b || !b.html) return { grids: [], skipped: [] };
  const host = document.createElement("div");
  host.innerHTML = b.html;
  const tables = Array.from(host.querySelectorAll("table")).filter((t) => !t.parentElement?.closest("table"));
  const parsed = [];
  const skipped = [];
  for (const t of tables) {
    const g = htmlTableToGrid(t, 0);
    if (!g) continue;
    if (g.rows.length > DOC_GRID_MAX_ROWS || g.cols > DOC_GRID_MAX_COLS) {
      skipped.push(`${g.rows.length} 行 × ${g.cols} 列超出上限（300 行 × 40 列）`);
      continue;
    }
    parsed.push(g);
  }
  if (!parsed.length) return { grids: [], skipped };
  pushUndo(page, "Word 表格转为在线表格");
  const docEl = document.querySelector(`.block[data-id="${b.id}"]`);
  const x = Math.max(0, Math.round(Number(b.x) || 0));
  const baseH = docEl?.offsetHeight || Number(b.h) || 320;
  let y = Math.max(0, Math.round((Number(b.y) || 0) + baseH + 14));
  const seed = Date.now();
  const grids = parsed.map((g, i) => {
    const blk = {
      id: `b_g${seed.toString(36)}${i}${Math.random().toString(36).slice(2, 6)}`,
      type: "grid", x, y, w: Math.min(980, Math.max(420, 96 + g.cols * 116)),
      rows: g.rows, cols: g.cols, headerRow: g.headerRow, widths: [], heights: [], pad: "m",
    };
    y += Math.max(120, g.rows.length * 36 + 66) + 12;
    return blk;
  });
  const i = page.blocks.findIndex((x2) => x2.id === b.id);
  if (i < 0) return { grids: [], skipped };
  page.blocks.splice(i + 1, 0, ...grids);
  S.selBlock = grids[0].id;
  markDirty();
  renderCanvas();
  return { grids, skipped };
}

/** 按钮 / 菜单统一入口：转换并提示结果 */
export function convertDocTablesFlow(b) {
  const res = docTablesToGrids(b);
  if (!res.grids.length) {
    toast(res.skipped.length ? `Word 里的表格无法转换：${res.skipped[0]}` : "Word 文档里没有可转换的表格", "err");
    return res;
  }
  try { document.querySelector(`.block[data-id="${res.grids[0].id}"]`)?.scrollIntoView({ block: "nearest" }); } catch {}
  const skipNote = res.skipped.length ? `；${res.skipped.length} 张表未转换（${res.skipped[0]}）` : "";
  toast(`已把 ${res.grids.length} 张 Word 表格转为在线表格，插在文档下方，可编辑/嵌套${skipNote}${res.skipped.length ? "" : "；Ctrl+Z 可撤销"}`, res.skipped.length ? "err" : "ok");
  return res;
}

/* ---------------- Word 文档（只读预览） ---------------- */

function renderDoc(b) {
  const mini = !previewEnabled(b);
  compactMiniBlock(b, mini);
  const hasDocTables = /<table[\s>]/i.test(b.html || "");
  const el = blockEl(
    b,
    mini ? miniBlockHtml(b, "page") :
    `<div class="b-doc">
      <div class="doc-head">
        <span class="doc-name" title="${esc(b.name || "")}">${icon("page")}${esc(b.name || "Word 文档")}</span>
        <span class="tbl-badge-ro" title="预览只读；用 Word / WPS 打开可编辑，或点「表格转在线」">只读</span>
        <div class="doc-tools">
          ${hasDocTables ? `<button class="icon-btn" data-d="to-grid" title="把 Word 里的表格转为可编辑的在线表格（单元格内嵌套表也会还原成子表）" style="width:auto;padding:0 8px;font-size:11.5px;font-weight:600;color:var(--accent)">表格转在线</button>` : ""}
          <button class="icon-btn" data-d="expand" title="${b.expanded ? "还原大小" : "放大到整页"}">${icon(b.expanded ? "collapse" : "expand")}</button>
          <button class="icon-btn" data-d="open" title="用 Word / WPS 打开编辑（保存后自动同步）">${icon("file")}</button>
          <button class="icon-btn" data-d="refresh" title="重新读取内容">${icon("refresh")}</button>
        </div>
      </div>
      <div class="doc-body">${b.html || `<div class="doc-empty">正在读取…</div>`}</div>
    </div>`
  );
  if (mini) bindMiniPreview(b, el);
  else {
    hydrateInlineAssets(el.querySelector(".doc-body") || el);
    el.querySelector('[data-d="expand"]').onclick = (e) => { e.stopPropagation(); toggleExpandBlock(b.id); };
    el.querySelector('[data-d="to-grid"]')?.addEventListener("click", (e) => { e.stopPropagation(); convertDocTablesFlow(b); });
    el.querySelector('[data-d="open"]').onclick = (e) => { e.stopPropagation(); openDocExternal(b, el); };
    el.querySelector('[data-d="refresh"]').onclick = async (e) => {
      e.stopPropagation();
      await reloadDoc(b, el);
      toast("已重新读取文档", "ok");
    };
  }
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

async function reloadDoc(b, el) {
  try {
    let path = b.source?.path && b.mode === "link" ? b.source.path : "";
    if (!path && b.source?.asset) path = await api.assetPath(b.source.asset);
    if (!path) return false;
    const doc = await api.readDocx(path);
    b.html = doc.html;
    b.plain = doc.plain;
    const body = el.querySelector(".doc-body");
    if (body) body.innerHTML = doc.html || `<div class="doc-empty">（文档是空的）</div>`;
    markDirty();
    return true;
  } catch (err) {
    toast(String(err), "err");
    return false;
  }
}

async function openDocExternal(b, el) {
  try {
    let path = await resolveOpenPath(b);
    if (!path) throw new Error("找不到文档文件");
    await api.openExternal(path);
    startWatch(b.id, path, async (changed) => {
      const doc = await api.readDocx(changed);
      b.html = doc.html;
      b.plain = doc.plain;
      if (b.source?.asset) api.copyIntoAsset(b.source.asset, changed).catch(() => {});
      const body = el.querySelector(".doc-body");
      if (body) body.innerHTML = doc.html || `<div class="doc-empty">（文档是空的）</div>`;
      b.syncedAt = Date.now();
      markDirty();
      return true;
    });
    toast(`已用 Word / WPS 打开「${path.split(/[\\/]/).pop()}」，保存后笔记自动更新`, "ok");
  } catch (e) {
    toast(String(e), "err");
  }
}

/* ---------------- 图表 ---------------- */

function renderChart(b) {
  const el = blockEl(b, `<div class="b-chart"><div class="chart-title">${esc(b.title || "图表")}<span>${b.kind === "pie" ? "饼图" : b.kind === "line" ? "折线图" : "柱状图"} · 双击空白处编辑数据源</span></div><div class="chart-body" style="height:${(b.h || 300) - 56}px">${renderChartSvg(b)}</div></div>`);
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

/* ---------------- 表格 ---------------- */

function renderTable(b) {
  // 导入 xlsx 时已经把 sheet 数据解析进笔记，默认直接显示只读预览；
  // 只有解析失败（没有 sheets）或用户手动关闭时才退回小文件卡。
  const mini = !previewEnabled(b);
  compactMiniBlock(b, mini);
  const el = blockEl(b, mini ? miniBlockHtml(b, "table") : `<div class="tbl-inner"></div>`);
  el.classList.add("table-host");
  if (b.h) el.classList.add("sized-h");
  if (mini) bindMiniPreview(b, el);
  else renderTableBlock(b, el.querySelector(".tbl-inner"));
  return el;
}

/* ---------------- 在线表格（可编辑） ---------------- */

function renderGrid(b) {
  b.rows ||= makeGrid(3, 3).rows;
  const el = blockEl(b, `<div class="grid-inner"></div>`);
  el.classList.add("grid-host");
  // 手动拉高过块时，让行高跟着块高走（四角绿点缩放不再是空白）
  if (b.h) el.classList.add("sized-h");
  renderGridBlock(b, el.querySelector(".grid-inner"));
  el.addEventListener("pointerdown", (e) => { selectBlock(b.id); });
  return el;
}

/* ---------------- 选中 / 拖拽 / 缩放 ---------------- */

/* ---------------- 多选 / 分组 / 对齐 / 吸附（白板增强） ---------------- */

let lastMarqueeAt = 0;

function selectedIds() {
  const valid = new Set((currentPage()?.blocks || []).map((b) => b.id));
  let ids = (S.selBlocks || []).length ? S.selBlocks.slice() : (S.selBlock ? [S.selBlock] : []);
  // 其它模块直接改 S.selBlock（如表格单元格选中）时，以它为准
  if (S.selBlock && !ids.includes(S.selBlock)) ids = [S.selBlock];
  return ids.filter((id) => valid.has(id));
}

function paintSelection() {
  document.querySelectorAll(".block.is-active").forEach((el) => el.classList.remove("is-active"));
  for (const id of selectedIds()) document.querySelector(`.block[data-id="${id}"]`)?.classList.add("is-active");
}

/** 按 id 列表选中（组内任一块被选中时自动带上同组其它块） */
export function selectBlocks(ids) {
  const page = currentPage();
  const blocks = page?.blocks || [];
  const want = new Set(ids || []);
  const groups = new Set(blocks.filter((b) => want.has(b.id) && b.group).map((b) => b.group));
  const out = [];
  for (const b of blocks) {
    if (want.has(b.id) || (b.group && groups.has(b.group))) out.push(b.id);
  }
  S.selBlocks = out;
  S.selBlock = out[0] || null;
  paintSelection();
  document.querySelectorAll(".block.is-object").forEach((el) => el.classList.remove("is-object"));
  document.querySelectorAll(".tbl-wrap td.sel").forEach((td) => td.classList.remove("sel"));
  if (out.length === 1) {
    const el = document.querySelector(`.block[data-id="${out[0]}"]`);
    if (el && el.classList.contains("b-ink")) {
      const canvas = el.querySelector("canvas");
      if (canvas) Ink.showInkBar(canvas, () => el._inkRepaint?.());
    } else Ink.hideInkBar();
  } else Ink.hideInkBar();
  updateSelBar();
}

export function selectBlock(id) {
  if (!id) { selectBlocks([]); S.selBlock = null; return; }
  const b = findBlock(id);
  if (!b) { selectBlocks([]); S.selBlock = null; return; }
  // 已有多选时点在已选中的块上：保持多选（便于整组拖动）；分组块则继续展开整组
  if ((S.selBlocks || []).length > 1 && S.selBlocks.includes(id) && !b.group) {
    S.selBlock = id;
    updateSelBar();
    return;
  }
  let ids = [id];
  if (b.group && !isFlowLayout()) {
    const others = (currentPage()?.blocks || []).filter((x) => x.group === b.group && x.id !== id).map((x) => x.id);
    ids = ids.concat(others);
  }
  selectBlocks(ids);
  S.selBlock = id; // 主选中块保持为实际点击的那一块
}

const fullRect = (els) => {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const el of els) {
    const q = el.getBoundingClientRect();
    l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom);
  }
  return { left: l, top: t, right: r, bottom: b, w: r - l, h: b - t };
};

function ensureSelBar() {
  let bar = document.getElementById("sel-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "sel-bar";
    bar.className = "sel-bar";
    bar.hidden = true;
    bar.innerHTML = [
      '<button class="sb-btn" data-sb="left" title="左对齐（单块：贴齐页面左边）">左对齐</button>',
      '<button class="sb-btn" data-sb="hcenter" title="水平居中（单块：在页面里居中）">居中</button>',
      '<button class="sb-btn" data-sb="right" title="右对齐（单块：贴齐页面右边）">右对齐</button>',
      '<i class="sb-sep"></i>',
      '<button class="sb-btn" data-sb="top" title="顶对齐">顶对齐</button>',
      '<button class="sb-btn" data-sb="vcenter" title="垂直居中">垂直居中</button>',
      '<button class="sb-btn" data-sb="bottom" title="底对齐">底对齐</button>',
      '<i class="sb-sep"></i>',
      '<button class="sb-btn" data-sb="hdist" title="水平等距分布（需 3 个及以上块）">水平等距</button>',
      '<button class="sb-btn" data-sb="vdist" title="垂直等距分布（需 3 个及以上块）">垂直等距</button>',
      '<i class="sb-sep"></i>',
      '<button class="sb-btn" data-sb="group" title="把选中的块编为一组，一起选中 / 拖动">分组</button>',
      '<button class="sb-btn" data-sb="ungroup" title="取消分组">取消分组</button>',
    ].join("");
    document.body.appendChild(bar);
  }
  if (!bar.dataset.bound) {
    bar.dataset.bound = "1";
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-sb]");
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      const act = btn.dataset.sb;
      if (act === "group") groupSelected();
      else if (act === "ungroup") ungroupSelected();
      else alignSelection(act);
    });
  }
  return bar;
}

/** 选中块浮动条：对齐 / 分布 / 分组，贴选区上方（放不下时放下方） */
export function updateSelBar() {
  const bar = ensureSelBar();
  const ids = selectedIds();
  if (isFlowLayout() || !ids.length) { bar.hidden = true; return; }
  const els = ids.map((id) => document.querySelector(`.block[data-id="${id}"]`)).filter(Boolean);
  if (!els.length) { bar.hidden = true; return; }
  const ae = document.activeElement;
  if (ids.length === 1 && ae && ae.isContentEditable && els[0].contains(ae)) { bar.hidden = true; return; }
  const r = fullRect(els);
  if (r.right < 0 || r.bottom < 0 || r.left > innerWidth || r.top > innerHeight) { bar.hidden = true; return; }
  bar.hidden = false;
  bar.querySelectorAll('[data-sb="hdist"],[data-sb="vdist"]').forEach((b) => { b.disabled = ids.length < 3; });
  const page = currentPage();
  const selBlocksArr = ids.map((id) => page?.blocks?.find((b) => b.id === id)).filter(Boolean);
  const hasGroup = selBlocksArr.some((b) => b.group);
  const ug = bar.querySelector('[data-sb="ungroup"]'); if (ug) ug.disabled = !hasGroup;
  const gr = bar.querySelector('[data-sb="group"]'); if (gr) gr.disabled = ids.length < 2;
  const bw = bar.offsetWidth || 430, bh = bar.offsetHeight || 34;
  const left = Math.max(8, Math.min(Math.round(r.left + r.w / 2 - bw / 2), innerWidth - bw - 8));
  let top = Math.round(r.top - bh - 10);
  if (top < 46) top = Math.min(innerHeight - bh - 8, Math.round(r.bottom + 10));
  bar.style.left = `${left}px`;
  bar.style.top = `${Math.max(8, top)}px`;
}

function writeXY(b) {
  const el = document.querySelector(`.block[data-id="${b.id}"]`);
  if (el) { el.style.left = `${b.x}px`; el.style.top = `${b.y}px`; }
}

/** 对齐 / 等距分布：单块时左/居中/右相对页面宽度；多块按选区包围盒 */
export function alignSelection(act) {
  const page = currentPage();
  if (!page) return false;
  const ids = selectedIds();
  const items = ids.map((id) => {
    const b = page.blocks.find((x) => x.id === id);
    if (!b) return null;
    const el = document.querySelector(`.block[data-id="${id}"]`);
    return { b, w: el?.offsetWidth || b.w || 100, h: el?.offsetHeight || b.h || 60 };
  }).filter(Boolean);
  if (!items.length) return false;
  const multi = items.length > 1;
  if ((act === "hdist" || act === "vdist") && (multi ? items.length < 3 : true)) {
    toast("等距分布需要至少 3 个块", "err");
    return false;
  }
  const pageW = $("#blocks")?.clientWidth || 0;
  const left = Math.min(...items.map((i) => i.b.x || 0));
  const right = Math.max(...items.map((i) => (i.b.x || 0) + i.w));
  const top = Math.min(...items.map((i) => i.b.y || 0));
  const bottom = Math.max(...items.map((i) => (i.b.y || 0) + i.h));
  pushUndo();
  switch (act) {
    case "left": items.forEach((i) => { i.b.x = multi ? left : 0; }); break;
    case "hcenter": {
      const c = !multi && pageW ? pageW / 2 : (left + right) / 2;
      items.forEach((i) => { i.b.x = Math.round(c - i.w / 2); });
      break;
    }
    case "right": {
      const r = !multi && pageW ? pageW : right;
      items.forEach((i) => { i.b.x = Math.round(r - i.w); });
      break;
    }
    case "top": items.forEach((i) => { i.b.y = multi ? top : 0; }); break;
    case "vcenter": { const c = (top + bottom) / 2; items.forEach((i) => { i.b.y = Math.round(c - i.h / 2); }); break; }
    case "bottom": items.forEach((i) => { i.b.y = Math.round(bottom - i.h); }); break;
    case "hdist": {
      const sorted = items.slice().sort((a, b) => (a.b.x || 0) - (b.b.x || 0));
      const sumW = sorted.reduce((s2, i) => s2 + i.w, 0);
      const gap = (right - left - sumW) / (sorted.length - 1);
      let x = left;
      sorted.forEach((i) => { i.b.x = Math.round(x); x += i.w + gap; });
      break;
    }
    case "vdist": {
      const sorted = items.slice().sort((a, b) => (a.b.y || 0) - (b.b.y || 0));
      const sumH = sorted.reduce((s2, i) => s2 + i.h, 0);
      const gap = (bottom - top - sumH) / (sorted.length - 1);
      let y = top;
      sorted.forEach((i) => { i.b.y = Math.round(y); y += i.h + gap; });
      break;
    }
    default: return false;
  }
  items.forEach((i) => {
    i.b.x = Math.max(0, Math.round(i.b.x || 0));
    i.b.y = Math.max(0, Math.round(i.b.y || 0));
    writeXY(i.b);
  });
  markDirty();
  growSheet();
  updateSelBar();
  return true;
}

/** 把选中的多个块编为一组（组内一起选中、一起拖动） */
export function groupSelected() {
  const ids = selectedIds();
  if (ids.length < 2) { toast("先框选至少两个块再分组", "err"); return false; }
  const page = currentPage();
  if (!page) return false;
  pushUndo();
  const gid = `g_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  for (const b of page.blocks || []) if (ids.includes(b.id)) b.group = gid;
  markDirty();
  renderCanvas();
  selectBlocks(ids);
  toast(`已把 ${ids.length} 个块编为一组`, "ok");
  return true;
}

/** 取消选中块所在的分组 */
export function ungroupSelected() {
  const ids = selectedIds();
  const page = currentPage();
  if (!page || !ids.length) return false;
  const groups = new Set(page.blocks.filter((b) => ids.includes(b.id) && b.group).map((b) => b.group));
  if (!groups.size) { toast("选中的块还没有分组", "err"); return false; }
  pushUndo();
  let n = 0;
  for (const b of page.blocks) if (b.group && groups.has(b.group)) { delete b.group; n++; }
  markDirty();
  renderCanvas();
  selectBlocks(ids);
  toast(`已取消分组（${n} 个块）`, "ok");
  return true;
}

/* 拖动时的吸附参考线：与其它块的左/中/右、上/中/下对齐，或页面的左/中/右 */
function dragTargets(exclude) {
  const page = currentPage();
  const box = $("#blocks");
  const xs = [0], ys = [];
  const pw = box?.clientWidth || 0;
  if (pw) xs.push(Math.round(pw / 2), pw);
  for (const o of page?.blocks || []) {
    if (exclude.has(o.id)) continue;
    const el = document.querySelector(`.block[data-id="${o.id}"]`);
    if (!el) continue;
    const x = o.x || 0, y = o.y || 0, w = el.offsetWidth || o.w || 0, h = el.offsetHeight || o.h || 0;
    xs.push(x, Math.round(x + w / 2), x + w);
    ys.push(y, Math.round(y + h / 2), y + h);
  }
  return { xs, ys };
}

function snapDelta(boxX, boxY, bw, bh, targets, thr) {
  const xe = [boxX, boxX + bw / 2, boxX + bw];
  const ye = [boxY, boxY + bh / 2, boxY + bh];
  let bx = null, by = null;
  for (const e of xe) for (const t of targets.xs) {
    const d = t - e;
    if (Math.abs(d) <= thr && (!bx || Math.abs(d) < Math.abs(bx.d) - 0.01)) bx = { d, pos: t };
  }
  for (const e of ye) for (const t of targets.ys) {
    const d = t - e;
    if (Math.abs(d) <= thr && (!by || Math.abs(d) < Math.abs(by.d) - 0.01)) by = { d, pos: t };
  }
  return { dx: bx ? bx.d : 0, dy: by ? by.d : 0, gx: bx ? bx.pos : null, gy: by ? by.pos : null };
}

/** 清除所有吸附参考线（固定定位覆盖层，不随画布缩放重绘大图层） */
function clearSnapGuides() {
  document.querySelectorAll(".snap-guide").forEach((x) => x.remove());
}

/** 删除当前选中的全部块（多选 / 分组时一起删） */
export function deleteSelected() {
  const ids = selectedIds();
  if (!ids.length) return;
  if (ids.length === 1) { deleteBlock(ids[0]); return; }
  const page = currentPage();
  if (!page) return;
  pushUndo();
  const set = new Set(ids);
  page.blocks = page.blocks.filter((b) => !set.has(b.id));
  S.selBlock = null;
  S.selBlocks = [];
  markDirty();
  renderCanvas();
}

export function bindCanvas() {
  const scroll = $("#canvas-scroll");

  // 单击空白 → 取消选中（不新建块）
  $("#sheet").addEventListener("pointerdown", (e) => {
    if (e.target.closest(".block")) { lastBlockPointerDownAt = Date.now(); return; }
    if (e.target.closest("#page-title")) return;
    selectBlock(null);
  }, true);

  // 空白拖动 → 框选多个块（白板视图）：拖出选框选全部相交块；没拖动则仍是单击新建文字
  $("#sheet").addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.pointerType === "touch" || isFlowLayout() || spaceDown) return;
    if (e.target.closest(".block, .sheet-head, #page-title, button, input, select, textarea, a, .icon-btn")) return;
    if (!$("#modal-overlay")?.hidden || !$("#menu")?.hidden) return;
    const sx = e.clientX, sy = e.clientY;
    let box = null, active = false;
    const move = (ev) => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!active) {
        if (Math.abs(dx) + Math.abs(dy) < 5) return;
        active = true;
        box = document.createElement("div");
        box.className = "marquee";
        document.body.appendChild(box);
        document.body.classList.add("marquee-on");
        selectBlocks([]);
      }
      Object.assign(box.style, {
        left: `${Math.min(sx, ev.clientX)}px`, top: `${Math.min(sy, ev.clientY)}px`,
        width: `${Math.abs(dx)}px`, height: `${Math.abs(dy)}px`,
      });
    };
    const up = (ev) => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("marquee-on");
      if (!active) return;
      const l = Math.min(sx, ev.clientX), t = Math.min(sy, ev.clientY);
      const r = Math.max(sx, ev.clientX), btm = Math.max(sy, ev.clientY);
      box?.remove();
      const hit = [];
      document.querySelectorAll("#blocks .block").forEach((bl) => {
        const q = bl.getBoundingClientRect();
        if (q.right >= l && q.left <= r && q.bottom >= t && q.top <= btm) hit.push(bl.dataset.id);
      });
      lastMarqueeAt = Date.now();
      lastBlockActionAt = Date.now();
      if (hit.length) selectBlocks(hit); else selectBlock(null);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  });

  // 单击页面空白处 → 就地新建文本块（OneNote 式）。
  // 刚拖过/缩放过块时 700ms 内不新建；新建的空块失焦后会自动消失，不会留下空白框。
  $("#sheet").addEventListener("click", (e) => {
    if (Date.now() - lastMarqueeAt < 500) return; // 刚框选完不要顺手新建文字块
    // 手机端流式布局没有拖动/缩放手势，不做「刚点过块 600ms 内忽略」的防误触——
    // 否则刚点过块或刚输完字马上点空白新建第二段会被吞掉，表现为时灵时不灵。
    const compactFlow = window.matchMedia("(max-width: 640px)").matches;
    if (!compactFlow) {
      if (Date.now() - lastBlockActionAt < 700) return;
      if (Date.now() - lastBlockPointerDownAt < 600) return;
    }
    if (e.target.closest(".block")) return;
    if (e.target.closest(".sheet-head, #page-title")) return;
    if (menuJustClosed()) return;
    // 流式视图：点空白处直接在末尾追加新块（触摸坐标在白板里已无意义）
    let pos = {};
    if (!isFlowLayout()) {
      const rect = $("#blocks").getBoundingClientRect();
      const px = (e.clientX - rect.left) / S.zoom;
      const py = (e.clientY - rect.top) / S.zoom;
      // 点在已有块边缘附近（16px 内）：视为想选中它，而不是跳到空白处新建文字块
      let near = null, best = Infinity;
      for (const blk of currentPage()?.blocks || []) {
        const be = document.querySelector(`.block[data-id="${blk.id}"]`);
        if (!be) continue;
        const bx = blk.x || 0, by = blk.y || 0, bw = be.offsetWidth || blk.w || 0, bh = be.offsetHeight || blk.h || 0;
        const pad = 16;
        if (px >= bx - pad && px <= bx + bw + pad && py >= by - pad && py <= by + bh + pad) {
          const dist = Math.max(bx - px, px - (bx + bw), by - py, py - (by + bh), 0);
          if (dist < best) { best = dist; near = blk; }
        }
      }
      if (near) { selectBlock(near.id); return; }
      pos = {
        x: Math.max(0, px),
        y: Math.max(0, py - 14),
      };
    }
    const block = addBlock("text", pos, { focus: true, html: "", fresh: true });
    if (block) {
      const el = document.querySelector(`.block[data-id="${block.id}"] .b-text`);
      el?.focus();
    }
  });

  // 拖动块：不再用顶部小横条，直接按住块体就能拖。
  // 正在编辑的文字/代码/说明用 Alt + 拖，避免抢走文字选区；
  // 多选 / 同组时整组一起移动，并按其它块的边缘与中线吸附（显示参考线）。
  // 性能：pointermove 只记录坐标，统一在 requestAnimationFrame 里用 transform 平移（走合成层，
  //       不逐帧改 left/top 触发布局）；松手时再一次性写回 left/top 与数据模型。
  $("#blocks").addEventListener("pointerdown", (e) => {
    if (isFlowLayout()) return; // 流式视图不支持拖块（顺序由页面块序决定）
    if (e.button !== 0 || e.pointerType === "touch" || spaceDown) return;
    // 缩放手柄 / 列宽手柄 / 可点元素优先
    if (e.target.closest(".block-edge, .block-corner, .col-grip")) return;
    if (e.target.closest("button, a, input, select, textarea, .icon-btn, .pg-link, .todo-box, .blk-tag, .blk-tag-add, .blk-tag-ghost, .blk-tags")) return;
    // 单元格拖选 / 手写画布：默认让位给内部交互；按住 Alt 则强制拖整块。
    if (e.target.closest("[data-r], canvas") && !e.altKey) return;
    const el = e.target.closest(".block");
    if (!el?.dataset.id) return;
    const b = findBlock(el.dataset.id);
    if (!b) return;
    const editing = e.target.closest("[contenteditable='true']");
    // 文字输入区：按下去就交给浏览器——首次按住拖动也能直接选字。
    if (editing && !e.altKey) return;
    if (editing) {
      e.preventDefault(); // Alt+拖：阻止浏览器默认聚焦/选区，由这里拖动整块
      try { getSelection()?.removeAllRanges(); } catch {}
    }
    // 按下即选中（分组会自动带上同组块）
    selectBlock(b.id);
    if (document.activeElement?.isContentEditable) document.activeElement.blur();

    const movingIds = selectedIds().includes(b.id) ? selectedIds() : [b.id];
    const single = movingIds.length === 1;
    const sx = e.clientX, sy = e.clientY;
    // 小文件卡片单独拖动时吸附网格；多选/成组时走普通自由拖动
    const isMiniFile = single && (b.type === "file" || b.type === "doc") && !b.preview;
    const g = isMiniFile ? fileGridGeom() : null;
    const starts = movingIds.map((id) => {
      const blk = findBlock(id);
      const be = document.querySelector(`.block[data-id="${id}"]`);
      return { id, b: blk, el: be, x: blk?.x || 0, y: blk?.y || 0, w: be?.offsetWidth || blk?.w || 100, h: be?.offsetHeight || blk?.h || 60 };
    }).filter((s2) => s2.b);
    if (!starts.length) return;
    const minX0 = Math.min(...starts.map((s2) => s2.x)), maxX0 = Math.max(...starts.map((s2) => s2.x + s2.w));
    const minY0 = Math.min(...starts.map((s2) => s2.y)), maxY0 = Math.max(...starts.map((s2) => s2.y + s2.h));
    const start = { bx: b.x || 0, by: b.y || 0 };
    const origCol = g ? Math.max(0, Math.round((start.bx - g.baseX) / g.stepX)) : 0;
    const origRow = g ? Math.max(0, Math.round((start.by - g.baseY) / g.stepY)) : 0;
    let slot = { col: origCol, row: origRow };
    let started = false, moved = false;
    let targets = null;
    let raf = 0;
    let lastX = sx, lastY = sy;
    let boxRect = null;
    let gv = null, gh = null;

    const showGuides = (gx, gy) => {
      const zoom = S.zoom || 1;
      if (gx != null && boxRect) {
        if (!gv) { gv = document.createElement("div"); gv.className = "snap-guide v"; document.body.appendChild(gv); }
        gv.style.transform = `translate3d(${Math.round(boxRect.left + gx * zoom)}px, 0, 0)`;
      } else if (gv) { gv.remove(); gv = null; }
      if (gy != null && boxRect) {
        if (!gh) { gh = document.createElement("div"); gh.className = "snap-guide h"; document.body.appendChild(gh); }
        gh.style.transform = `translate3d(0, ${Math.round(boxRect.top + gy * zoom)}px, 0)`;
      } else if (gh) { gh.remove(); gh = null; }
    };
    const removeGuides = () => {
      if (gv) { gv.remove(); gv = null; }
      if (gh) { gh.remove(); gh = null; }
      clearSnapGuides();
    };

    const begin = () => {
      if (started) return;
      started = true;
      pushUndo();
      document.querySelectorAll(".block.is-object").forEach((x) => x.classList.remove("is-object"));
      starts.forEach((s2) => s2.el?.classList.add("is-object", "is-dragging"));
      document.body.classList.add("is-block-dragging");
      try { getSelection()?.removeAllRanges(); } catch {}
      const bar = document.getElementById("sel-bar"); if (bar) bar.hidden = true;
      if (!g) targets = dragTargets(new Set(movingIds));
      boxRect = $("#blocks")?.getBoundingClientRect() || null;
    };

    // 真正应用当前坐标：只做 transform 平移（不触发布局），松手时再落 left/top
    const apply = () => {
      raf = 0;
      const dx = lastX - sx, dy = lastY - sy;
      if (!started) {
        if (Math.abs(dx) + Math.abs(dy) < 4) return;
        moved = true;
        begin();
      }
      const zoom = S.zoom || 1;
      if (g) {
        // 文件卡片：实时跟随鼠标，松手才吸附网格
        b.x = Math.max(0, start.bx + dx / zoom);
        b.y = Math.max(0, start.by + dy / zoom);
        const ddx = dx / zoom, ddy = dy / zoom;
        const cstep = Math.round(ddx / g.stepX), rstep = Math.round(ddy / g.stepY);
        slot = {
          col: Math.max(0, origCol + (Math.abs(ddx) > 8 ? (cstep || Math.sign(ddx)) : cstep)),
          row: Math.max(0, origRow + (Math.abs(ddy) > 8 ? (rstep || Math.sign(ddy)) : rstep)),
        };
        starts.forEach((s2) => {
          if (!s2.el) return;
          const tx = Math.round((s2.b.x - s2.x) * 2) / 2;
          const ty = Math.round((s2.b.y - s2.y) * 2) / 2;
          s2.el.style.transform = tx || ty ? `translate3d(${tx}px, ${ty}px, 0)` : "";
        });
        return;
      }
      let ox = dx / zoom, oy = dy / zoom;
      if (targets) {
        // 整组包围盒吸附：与其它块的左/中/右、上/中/下对齐（阈值随缩放换算成 7px 屏幕距离）
        const bw = maxX0 - minX0, bh = maxY0 - minY0;
        const sn = snapDelta(minX0 + ox, minY0 + oy, bw, bh, targets, 7 / zoom);
        ox += sn.dx; oy += sn.dy;
        showGuides(sn.gx, sn.gy);
      }
      if (single) {
        b.x = Math.max(0, Math.round((starts[0].x + ox) / 2) * 2);
        b.y = Math.max(0, Math.round((starts[0].y + oy) / 2) * 2);
      } else {
        ox = Math.max(ox, -minX0); oy = Math.max(oy, -minY0);
        for (const s2 of starts) {
          s2.b.x = Math.round(s2.x + ox);
          s2.b.y = Math.round(s2.y + oy);
        }
      }
      for (const s2 of starts) {
        if (!s2.el) continue;
        const tx = s2.b.x - s2.x, ty = s2.b.y - s2.y;
        s2.el.style.transform = tx || ty ? `translate3d(${tx}px, ${ty}px, 0)` : "";
      }
    };

    const flush = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      apply();
    };
    const onMove = (ev) => {
      lastX = ev.clientX; lastY = ev.clientY;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const up = (ev) => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      if (ev && typeof ev.clientX === "number") { lastX = ev.clientX; lastY = ev.clientY; }
      flush();
      starts.forEach((s2) => s2.el?.classList.remove("is-dragging", "is-object"));
      document.body.classList.remove("is-block-dragging");
      removeGuides();
      lastBlockActionAt = Date.now();
      if (moved && g) {
        const pos = fileSlotXY(slot.col, slot.row, g);
        b.x = pos.x;
        b.y = pos.y;
        const others = miniFileBlocks().filter((x) => x !== b);
        const hit = others.find((o) => fileOverlaps(o, { x: b.x, y: b.y }));
        if (hit) {
          const occupied = miniFileBlocks().filter((o) => o !== hit);
          const free = nearestFreeFileSlot(origCol, origRow, g, occupied);
          if (free) {
            hit.x = free.x;
            hit.y = free.y;
            const hitEl = document.querySelector(`.block[data-id="${hit.id}"]`);
            if (hitEl) { hitEl.style.left = `${hit.x}px`; hitEl.style.top = `${hit.y}px`; }
          }
        }
      }
      // 一次性落回 left/top（与 transform 同一帧提交，不会闪跳）
      for (const s2 of starts) {
        s2.b.x = Math.max(0, Math.round(s2.b.x || 0));
        s2.b.y = Math.max(0, Math.round(s2.b.y || 0));
        if (s2.el) {
          s2.el.style.transform = "";
          s2.el.style.left = `${s2.b.x}px`;
          s2.el.style.top = `${s2.b.y}px`;
        }
      }
      if (moved) { markDirty(); growSheet(); }
      // 没拖动=单击：未编辑的文字块进入编辑（拖动态已 preventDefault，需手动聚焦）
      if (!moved && editing) {
        try { editing.focus(); } catch {}
        S.editingBlock = b.id;
        el.classList.add("is-active", "is-editing");
        el.classList.remove("is-object");
      }
      updateSelBar();
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  });

  // 缩放块：四条边只改对应轴（e/w 改宽、n/s 改高），四角同时改宽高（图片等比）。
  // 文字/待办/图文块也支持改高度：超出内容在块内滚动；双击上下边恢复自动高度。
  $("#blocks").addEventListener("pointerdown", (e) => {
    if (isFlowLayout()) return;
    const handle = e.target.closest(".block-edge, .block-corner");
    if (!handle) return;
    const el = handle.closest(".block");
    const b = findBlock(el?.dataset.id);
    if (!el || !b) return;
    e.preventDefault();
    e.stopPropagation();
    pushUndo();
    const dir = handle.dataset.dir || "se";
    const isCorner = dir.length === 2;
    const hasE = dir.includes("e"), hasW = dir.includes("w"), hasS = dir.includes("s"), hasN = dir.includes("n");
    const rect = { x: b.x || 0, y: b.y || 0, w: el.offsetWidth || b.w || 200, h: el.offsetHeight || b.h || 80 };
    const isTextLike = b.type === "text" || b.type === "todo" || b.type === "combo";
    const MIN_W = isTextLike ? 96 : 120;
    const MIN_H = isTextLike ? 36 : 60;
    const keepRatio = isCorner && b.type === "image";
    const sx = e.clientX, sy = e.clientY;
    const zoom = S.zoom || 1;
    let raf = 0, lastX = sx, lastY = sy, moved = false;
    document.body.classList.add("is-block-resizing");

    const apply = () => {
      raf = 0;
      const dx = (lastX - sx) / zoom, dy = (lastY - sy) / zoom;
      let x = rect.x, y = rect.y, w = rect.w, h = rect.h;
      if (isCorner && keepRatio) {
        // 图片四角：等比缩放；锁定在画布内，左上不越界
        const wTry = hasE ? rect.w + dx : rect.w - dx;
        const hTry = hasS ? rect.h + dy : rect.h - dy;
        const k = Math.abs(wTry - rect.w) >= Math.abs(hTry - rect.h) ? wTry / Math.max(1, rect.w) : hTry / Math.max(1, rect.h);
        const minK = Math.max(0.2, MIN_W / Math.max(1, rect.w), MIN_H / Math.max(1, rect.h));
        let kk = clamp(k, minK, 8);
        if (hasW) kk = Math.min(kk, (rect.x + rect.w) / Math.max(1, rect.w));
        if (hasN) kk = Math.min(kk, (rect.y + rect.h) / Math.max(1, rect.h));
        kk = Math.max(kk, minK);
        w = rect.w * kk; h = rect.h * kk;
        if (hasW) x = rect.x + rect.w - w;
        if (hasN) y = rect.y + rect.h - h;
      } else {
        // 单轴：只改被拖的方向，另一轴完全不动（不会左右乱跳）
        if (hasE) w = Math.max(MIN_W, rect.w + dx);
        if (hasW) {
          const d = Math.max(-rect.x, Math.min(dx, rect.w - MIN_W));
          w = rect.w - d;
          x = rect.x + d;
        }
        if (hasS) h = Math.max(MIN_H, rect.h + dy);
        if (hasN) {
          const d = Math.max(-rect.y, Math.min(dy, rect.h - MIN_H));
          h = rect.h - d;
          y = rect.y + d;
        }
      }
      b.w = Math.max(MIN_W, Math.round(w));
      b.h = Math.max(MIN_H, Math.round(h));
      b.x = Math.max(0, Math.round(x));
      b.y = Math.max(0, Math.round(y));
      b.resized = true;
      b.autoSized = false;
      el.classList.add("sized-h");
      el.style.width = `${b.w}px`;
      el.style.height = `${b.h}px`;
      el.style.left = `${b.x}px`;
      el.style.top = `${b.y}px`;
      if (b.type === "chart") {
        const body = el.querySelector(".chart-body");
        if (body) body.style.height = `${Math.max(24, b.h - 56)}px`;
      }
      if (b.type === "ink") {
        const canvas = el.querySelector("canvas");
        if (canvas) {
          const dpr = window.devicePixelRatio || 1;
          canvas.width = b.w * dpr;
          canvas.height = b.h * dpr;
          canvas.style.width = `${b.w}px`;
          canvas.style.height = `${b.h}px`;
          canvas.getContext("2d").scale(dpr, dpr);
        }
      }
    };
    const onMove = (ev) => {
      lastX = ev.clientX; lastY = ev.clientY;
      if (Math.abs(lastX - sx) + Math.abs(lastY - sy) >= 1) moved = true;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const up = (ev) => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      if (ev && typeof ev.clientX === "number") { lastX = ev.clientX; lastY = ev.clientY; }
      if (Math.abs(lastX - sx) + Math.abs(lastY - sy) >= 1) moved = true;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      document.body.classList.remove("is-block-resizing");
      el.classList.remove("is-object");
      updateSelBar();
      if (!moved) return; // 只是点了一下边线：不改尺寸、不把文字块从自动高度变成固定高度
      apply();
      lastBlockActionAt = Date.now();
      markDirty();
      if (b.type === "table") {
        const inner = el.querySelector(".tbl-inner");
        if (inner) renderTableBlock(b, inner);
      }
      if (b.type === "ink" || b.type === "chart") renderCanvas();
      growSheet();
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  });

  // 双击文字/待办/图文块的上下边线：恢复自动高度
  $("#blocks").addEventListener("dblclick", (e) => {
    const handle = e.target.closest('.block-edge[data-dir="n"], .block-edge[data-dir="s"]');
    if (!handle) return;
    const el = handle.closest(".block");
    const b = findBlock(el?.dataset.id);
    if (!b || !(b.type === "text" || b.type === "todo" || b.type === "combo")) return;
    e.preventDefault();
    e.stopPropagation();
    pushUndo();
    delete b.h;
    delete b.resized;
    el.classList.remove("sized-h");
    el.style.height = "";
    markDirty();
    growSheet();
    updateSelBar();
  });

  // 空白 + 空格拖动平移
  let pan = null;
  let spaceDown = false;
  document.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !isEditing()) { spaceDown = true; scroll.style.cursor = "grab"; }
  });
  document.addEventListener("keyup", (e) => {
    if (e.code === "Space") { spaceDown = false; scroll.style.cursor = ""; }
  });
  scroll.addEventListener("pointerdown", (e) => {
    if (!spaceDown) return;
    e.preventDefault();
    pan = { x: e.clientX, y: e.clientY, sl: scroll.scrollLeft, st: scroll.scrollTop };
    scroll.style.cursor = "grabbing";
    const move = (ev) => {
      scroll.scrollLeft = pan.sl - (ev.clientX - pan.x);
      scroll.scrollTop = pan.st - (ev.clientY - pan.y);
    };
    const up = () => {
      scroll.style.cursor = spaceDown ? "grab" : "";
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  });

  // 选中工具条跟随滚动 / 焦点变化重新定位
  scroll.addEventListener("scroll", () => { if (S.selBlock && !isFlowLayout()) updateSelBar(); }, { passive: true });
  document.addEventListener("focusin", (e) => { if (e.target?.closest?.("#blocks")) setTimeout(updateSelBar, 0); });
  document.addEventListener("focusout", (e) => { if (e.target?.closest?.("#blocks")) setTimeout(updateSelBar, 30); });

  // Ctrl + 滚轮缩放（以鼠标位置为锚点）
  scroll.addEventListener("wheel", (e) => {
    if (!e.ctrlKey || isFlowLayout()) return;
    e.preventDefault();
    const r = scroll.getBoundingClientRect();
    applyZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), { x: e.clientX - r.left, y: e.clientY - r.top });
  }, { passive: false });

  // 选中整块后按 Delete / Backspace 删除（正在编辑文字或输入框里时不拦）
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    if (isEditing()) return;
    if (!$("#modal-overlay")?.hidden || !$("#menu")?.hidden) return;
    if (!selectedIds().length) return;
    e.preventDefault();
    deleteSelected();
  });

  // 页面标题
  $("#page-title").addEventListener("input", (e) => {
    const page = currentPage();
    if (!page) return;
    page.title = e.target.value;
    markDirty();
    renderPageList();
    updateStatus();
  });
  $("#page-title").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $("#blocks .b-text")?.focus(); }
  });
  // 手动清空标题后失焦：按正文自动补一个，避免留下"无标题页面"
  $("#page-title").addEventListener("blur", () => {
    setTimeout(() => { try { maybeAutoTitle(); } catch {} }, 60);
  });

  // 点击文本里的链接：[[页面链接]] 站内跳转；http(s)/mailto 外链用系统浏览器打开
  document.addEventListener("click", async (e) => {
    const anchor = e.target.closest(".b-text a[href]");
    if (anchor) {
      // 文字块本身始终是编辑态：单击链接就直接打开（拖选文字时不跳转，避免误触）
      const sel = getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      const href = (anchor.getAttribute("href") || "").trim();
      if (/^(https?:|mailto:)/i.test(href)) {
        e.preventDefault();
        e.stopPropagation();
        try { await api.openUrl(href); } catch (err) { toast(`打开链接失败：${String(err?.message || err)}`, "err"); }
      }
      return;
    }
    const link = e.target.closest(".pg-link");
    if (!link) return;
    const name = link.dataset.page;
    const page = currentPage();
    if (document.activeElement?.isContentEditable) {
      // 编辑态下不跳转，避免打断输入
      return;
    }
    emit("open-link", name);
  });
}

/* 缩放：工具栏 +/- 以纸张左上角为锚点（页面不整体滑动），
   滚轮缩放以鼠标位置为锚点，保证该点在屏幕上原地不动。 */
/** 手机/触摸屏：双指捏合缩放画布 */
export function initPinchZoom() {
  const scroll = $("#canvas-scroll");
  if (!scroll || scroll.dataset.pinch) return;
  scroll.dataset.pinch = "1";
  let startDist = 0;
  let startZoom = 1;
  let anchor = null;
  const dist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scroll.addEventListener("touchstart", (e) => {
    if (isFlowLayout() || e.touches.length !== 2) return;
    startDist = dist(e.touches);
    startZoom = S.zoom || 1;
    const r = scroll.getBoundingClientRect();
    anchor = {
      x: (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left,
      y: (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top,
    };
  }, { passive: true });
  scroll.addEventListener("touchmove", (e) => {
    if (isFlowLayout() || e.touches.length !== 2 || !startDist) return;
    e.preventDefault();
    const ratio = dist(e.touches) / startDist;
    applyZoom(startZoom * ratio, anchor);
  }, { passive: false });
  scroll.addEventListener("touchend", () => { startDist = 0; }, { passive: true });
}

export function applyZoom(z, anchor = null) {
  const world = $("#canvas-world");
  const scroll = $("#canvas-scroll");
  if (!world || !scroll) return;
  if (isFlowLayout()) {
    // 流式视图不缩放：页面永远 100% 适配屏宽
    S.zoom = 1;
    if (world.style.transform) world.style.transform = "";
    const zl = $("#zoom-label"); if (zl) zl.textContent = "100%";
    return;
  }
  const z0 = S.zoom || 1;
  const z1 = clamp(z, 0.5, 2);
  if (Math.abs(z1 - z0) < 0.0005) {
    $("#zoom-label").textContent = `${Math.round(z1 * 100)}%`;
    return;
  }
  const cw = scroll.clientWidth;
  const worldW = world.offsetWidth || cw;
  // 缩小到比可视区窄时水平居中，避免整张纸贴在左边
  const padOf = (zz) => Math.max(0, (cw - worldW * zz) / 2);
  const pad0 = padOf(z0);
  const pad = padOf(z1);

  // 工具栏 +/- 缩放（没有鼠标锚点）时，以纸张左上角为锚点：
  // 页面不会因为居中补偿而整体滑动，视觉上“方块待在原地不动”。
  const sheetRect = $("#sheet").getBoundingClientRect();
  const scrollRect = scroll.getBoundingClientRect();
  const ax = anchor ? anchor.x : clamp(sheetRect.left - scrollRect.left, 0, cw);
  const ay = anchor ? anchor.y : clamp(sheetRect.top - scrollRect.top, 0, scroll.clientHeight);
  // 锚点对应的未缩放坐标（以 #canvas-world 左上角为原点）
  const wx = (scroll.scrollLeft + ax - pad0) / z0;
  const wy = (scroll.scrollTop + ay) / z0;

  S.zoom = z1;
  world.style.transformOrigin = "0 0";
  world.style.transform = pad > 0.5 ? `translateX(${pad.toFixed(1)}px) scale(${z1})` : `scale(${z1})`;
  $("#zoom-label").textContent = `${Math.round(z1 * 100)}%`;

  // 回填滚动，让锚点仍落在同一屏幕位置
  scroll.scrollLeft = Math.round(pad + wx * z1 - ax);
  scroll.scrollTop = Math.round(wy * z1 - ay);
}

export function isEditing() {
  const a = document.activeElement;
  return !!(a && (a.isContentEditable || a.tagName === "INPUT" || a.tagName === "TEXTAREA"));
}

export function findBlock(id) {
  const page = currentPage();
  return page?.blocks?.find((b) => b.id === id);
}

/* ---------------- 新增 / 删除块 ---------------- */

export function nextSpot(h = 120) {
  const page = currentPage();
  const blocks = page?.blocks || [];
  let bottom = 0;
  for (const b of blocks) {
    const el = document.querySelector(`.block[data-id="${b.id}"]`);
    bottom = Math.max(bottom, (b.y || 0) + (el?.offsetHeight || b.h || 60));
  }
  return { x: 0, y: blocks.length ? bottom + 22 : 0 };
}

export function addBlock(type, opts = {}, extra = {}) {
  const page = currentPage();
  if (!page) return null;
  // opts.noUndo：作为复合操作的一部分（例如插入图片后自动附带的说明文字块）不再单独压撤销帧
  if (!opts.noUndo) pushUndo();
  // 新建文字块时套用「默认文字格式」；已有的块不受影响
  if (type === "text") {
    const d = S.db?.prefs?.defaults || {};
    if (d.fontFamily) extra.fontFamily = d.fontFamily;
    if (d.fontSize) extra.size = d.fontSize;
    if (d.lineHeight) extra.lineHeight = d.lineHeight;
    if (d.bold) extra.bold = true;
  }
  const spot = opts.y === undefined
    ? ((type === "file" || type === "doc") && !extra.preview ? nextFileSpot() : nextSpot())
    : { x: opts.x || 0, y: opts.y || 0 };
  const def = BLOCK_DEFAULTS[type] || {};
  const block = {
    id: `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    type,
    x: spot.x,
    y: spot.y,
    ...(opts.w || def.w ? { w: opts.w || def.w } : {}),
    ...(def.h ? { h: opts.h || def.h } : {}),
    ...extra,
  };
  page.blocks ||= [];
  page.blocks.push(block);
  markDirty();
  renderCanvas();
  const el = document.querySelector(`.block[data-id="${block.id}"]`);
  if (el) {
    growSheet();
    selectBlock(block.id);
    if (extra.focus) {
      const editor = el.querySelector("[contenteditable]");
      editor?.focus();
    }
  }
  return block;
}

/** 在指定块的正下方追加一个可编辑文字块并聚焦（图片 / 附件插入后的说明文字）。
 *  流式视图：追加到页面末尾，自然排在图片 / 附件下方；
 *  画布视图：按参考块底部定位，和它左对齐。没输入内容就失焦时，空块会自动收起。 */
export function addTextBelow(anchorId, opts = {}) {
  const b = findBlock(anchorId);
  if (!b) return null;
  let pos = {};
  if (!isFlowLayout()) {
    const el = document.querySelector(`.block[data-id="${anchorId}"]`);
    const h = el?.offsetHeight || b.h || 120;
    const gap = Number.isFinite(opts.gap) ? opts.gap : 8;
    pos = { x: Math.max(0, Math.round(b.x || 0)), y: Math.max(0, Math.round((b.y || 0) + h + gap)) };
  }
  const tb = addBlock("text", { ...pos, noUndo: true }, { html: "", focus: opts.focus !== false, fresh: true });
  if (tb) {
    companionIds.add(tb.id);
    const ed = document.querySelector(`.block[data-id="${tb.id}"] .b-text`);
    if (ed) ed.setAttribute("data-ph", opts.placeholder || "在下方写点说明…");
    try { document.querySelector(`.block[data-id="${tb.id}"]`)?.scrollIntoView({ block: "nearest" }); } catch {}
    // 图片 / Word 预览的尺寸是异步加载完才确定的：刚插入时块高还很小，
    // 等图片撑开后再把说明文字块挪到真正的下方，避免叠在图上。
    if (!isFlowLayout() && ["image", "doc", "file"].includes(b.type)) {
      const settle = () => {
        const ab = findBlock(anchorId), t = findBlock(tb.id);
        const ae = document.querySelector(`.block[data-id="${anchorId}"]`);
        const te = document.querySelector(`.block[data-id="${tb.id}"]`);
        if (!ab || !t || !ae || !te) return;
        if (String(t.html || "").replace(/<[^>]+>/g, "").trim()) return; // 已经开始写说明就不再挪动
        const want = Math.round((ab.y || 0) + (ae.offsetHeight || 0) + 8);
        if (Math.abs((t.y || 0) - want) > 6) {
          t.y = want;
          te.style.top = `${want}px`;
          try { growSheet(); } catch {}
        }
      };
      [180, 480, 1000, 1800].forEach((ms) => setTimeout(settle, ms));
    }
  }
  return tb;
}

/** 把一段文字作为新的文字块追加到指定页面末尾（不切换当前页面、不重绘当前画布，用于速记箱等后台收集） */
export function appendTextToPage(page, html) {
  if (!page) return null;
  const d = S.db?.prefs?.defaults || {};
  const blocks = (page.blocks ||= []);
  let bottom = 0;
  for (const b of blocks) bottom = Math.max(bottom, (b.y || 0) + (b.h || 80));
  const y = blocks.length ? bottom + 24 : 0;
  const block = {
    id: `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    type: "text",
    x: 0,
    y,
    html: String(html || ""),
    fresh: true,
    ...(d.fontFamily ? { fontFamily: d.fontFamily } : {}),
    ...(d.fontSize ? { size: d.fontSize } : {}),
    ...(d.lineHeight ? { lineHeight: d.lineHeight } : {}),
  };
  blocks.push(block);
  page.updated = Date.now();
  markDirty();
  return block;
}

export function deleteBlock(id) {
  const page = currentPage();
  if (!page) return;
  stopWatch(id);
  pushUndo();
  // 只删第一处命中：即使有历史残留的同 id 块，也不会一次删掉多个
  const at = page.blocks.findIndex((b) => b.id === id);
  if (at >= 0) page.blocks.splice(at, 1);
  S.selBlock = null;
  S.selBlocks = [];
  markDirty();
  renderCanvas();
}

export function duplicateBlock(id) {
  const page = currentPage();
  const b = findBlock(id);
  if (!b) return;
  pushUndo();
  const copy = JSON.parse(JSON.stringify(b));
  copy.id = `b_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  copy.y = (b.y || 0) + 30;
  copy.x = (b.x || 0) + 30;
  page.blocks.push(copy);
  markDirty();
  renderCanvas();
}

/* 右键文字时的格式菜单：
   只用 richfmt 的「文本偏移快照」套格式，绝不把脱离文档的旧 Range 塞回 selection ——
   那正是 Android WebView 上「右键编辑闪退 / 闪跳」的根因。 */
let menuTextRange = null;
let menuSelectedText = "";
/** 右键菜单从弹出到点项可能停留较久，把 blur 保护窗口放宽，避免 decorate 重建 DOM。 */
function markMenuBusy() { window.__fmtBusyUntil = Date.now() + 10000; }

function captureTextSelection() {
  markMenuBusy();
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) { menuTextRange = null; menuSelectedText = ""; rf.clear(); return; }
  const node = sel.anchorNode;
  const el = (node.nodeType === 1 ? node : node.parentElement)?.closest?.(".b-text[contenteditable]");
  menuTextRange = el ? sel.getRangeAt(0).cloneRange() : null;
  menuSelectedText = menuTextRange ? sel.toString() : "";
  // 偏移快照：即使 blur 后 decorate() 重建了 DOM，仍能按字符位置定位选区
  if (menuTextRange) rf.capture(menuTextRange);
  else rf.clear();
}
function menuEditor() {
  // 优先用格式引擎快照里的编辑器（DOM 重建后按偏移仍可定位）
  const viaRf = rf.currentEditor();
  if (viaRf && viaRf.isConnected) return viaRf;
  if (!menuTextRange) return null;
  const c = menuTextRange.commonAncestorContainer;
  return (c.nodeType === 1 ? c : c.parentElement)?.closest?.(".b-text") || null;
}
function fmtDirty() {
  const ed = menuEditor();
  if (ed && ed.isConnected) ed.dispatchEvent(new Event("input", { bubbles: true }));
}
/** 统一右键格式入口：全程走偏移快照，不碰真实 selection，避免孤儿 range 闪退 */
function fmtApply(name, val) {
  if (!rf.active()) return;
  markMenuBusy();
  try { rf.apply(name, val); } catch (e) { try { console.warn("fmt skipped:", name, e?.message || e); } catch {} }
  fmtDirty();
}
/** 把 "font-size:48px" 之类的样式串解析后交给纯 DOM 引擎 */
function fmtWrap(style) {
  if (!rf.active()) return;
  markMenuBusy();
  const css = {};
  String(style || "").split(";").forEach((p) => {
    const kv = p.split(":");
    if (kv.length === 2 && kv[0].trim()) {
      css[kv[0].trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = kv[1].trim();
    }
  });
  if (Object.keys(css).length) rf.inline(css);
  fmtDirty();
}
function fmtCmd(name, val) { fmtApply(name, val); }

/** 全色盘选择弹窗：预设色板 + 系统原生取色器，选完对快照选区套色 */
function pickColorDialog(kind, cb) {
  const isInk = kind === "ink";
  const presets = isInk
    ? ["#1c1c1e", "#ffffff", "#0a84ff", "#007aff", "#ff3b30", "#ff9500", "#ffcc00", "#30d158", "#34c759", "#5e5ce6", "#af52de", "#8e8e93"]
    : ["#fff3a3", "#ffd9a8", "#ffc9c9", "#b8f0cf", "#c3e6ff", "#e0d8ff", "#f8d4e8", "#d1d1d6", "transparent"];
  markMenuBusy();
  openModal({
    title: isInk ? "文字颜色" : "高亮颜色",
    body: `<div class="color-picker">
      <div class="cp-presets">${presets.map((c) => {
        const bg = c === "transparent" ? "repeating-conic-gradient(#ccc 0% 25%, #fff 0% 50%) 50% / 12px 12px" : c;
        return `<button class="cp-preset" data-c="${c}" style="background:${bg}" title="${c}"></button>`;
      }).join("")}</div>
      <label class="cp-custom">自定义颜色
        <input type="color" id="cp-native" value="${isInk ? "#0a84ff" : "#fff3a3"}" />
      </label>
      <div class="cp-hint">点色块立即应用，或用下方取色器选任意颜色</div>
    </div>`,
    foot: `<button class="btn" data-k="cancel">取消</button>`,
    onMount: (body, foot) => {
      let done = false;
      const apply = (c) => {
        if (done) return;
        done = true;
        closeModal();
        cb(c);
      };
      body.querySelectorAll(".cp-preset").forEach((b) => { b.onclick = () => apply(b.dataset.c); });
      const native = body.querySelector("#cp-native");
      if (native) native.onchange = () => apply(native.value);
      foot.querySelector('[data-k="cancel"]').onclick = () => { done = true; closeModal(); };
    },
  });
}

/* ---------- 右键菜单：剪切 / 复制 / 粘贴（最直白的文本操作放在最前面） ---------- */
const blockPlainText = (b) => stripHtml(b?.html || "").replace(/\u200b/g, "").trim();

async function clipWriteText(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}

async function copyBlockText(b) {
  const text = menuSelectedText || blockPlainText(b);
  if (!text) { toast("没有可复制的文字", "err"); return; }
  const ok = await clipWriteText(text);
  toast(ok ? (menuSelectedText ? "已复制选中文字" : "已复制整段文字") : "复制失败：请按 Ctrl+C 复制", ok ? "ok" : "err");
}

async function cutBlockText(b) {
  const text = menuSelectedText;
  if (!text) { toast("先在块里选中要剪切的文字，再点剪切", "err"); return; }
  const ok = await clipWriteText(text);
  if (!ok) { toast("剪切失败：无法写入剪贴板", "err"); return; }
  markMenuBusy();
  fmtApply("insertText", ""); // 用纯 DOM 引擎删掉选区（保留撤销帧）
  menuSelectedText = "";
  toast("已剪切", "ok");
}

async function pasteIntoBlock(b) {
  let text = "";
  try {
    if (!navigator.clipboard?.readText) throw new Error("no clipboard api");
    text = await navigator.clipboard.readText();
  } catch {
    toast("无法读取剪贴板：请点进块里按 Ctrl+V 粘贴（手机长按输入框粘贴）", "err");
    return;
  }
  if (!text) { toast("剪贴板是空的", "err"); return; }
  markMenuBusy();
  if (!rf.active()) {
    // 没有选区时粘贴到本块末尾（光标放到块尾并建立格式引擎快照）
    const ed = document.querySelector(`.block[data-id="${b.id}"] .b-text[contenteditable], .block[data-id="${b.id}"] .combo-text[contenteditable]`);
    if (!ed) { toast("请先点进文字块再粘贴", "err"); return; }
    try {
      ed.focus();
      const r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      rf.capture(r);
    } catch {}
  }
  fmtApply("insertText", text);
  toast("已粘贴", "ok");
}

export function blockMenu(id, x, y, target) {
  const b = findBlock(id);
  if (!b) return;
  const items = [];
  // 右键点在文字链接上：把「打开链接 / 复制链接地址」放到最前面
  const linkEl = target?.closest?.("a[href]");
  if ((b.type === "text" || b.type === "combo") && linkEl) {
    const href = (linkEl.getAttribute("href") || "").trim();
    if (/^(https?:|mailto:)/i.test(href)) {
      items.push(
        { label: "打开链接", icon: "link", run: () => { api.openUrl(href).catch((err) => toast(`打开链接失败：${String(err?.message || err)}`, "err")); } },
        { label: "复制链接地址", icon: "copy", run: async () => { const ok = await clipWriteText(href); toast(ok ? "已复制链接地址" : "复制失败", ok ? "ok" : "err"); } },
        "-"
      );
    }
  }
  if (b.type === "combo") {
    items.push(
      { label: "添加文件 / 图片到本块…", icon: "plus", run: () => pickComboItems(id) },
      "-"
    );
  }
  if (b.type === "text" || b.type === "combo") {
    captureTextSelection();
    // 最常用的剪切 / 复制 / 粘贴放最上面；字号、标题、对齐、列表等交给顶部工具栏 / 手机格式面板，不再把右键菜单撑成一面墙
    items.push(
      { label: menuSelectedText ? "剪切" : "剪切（先选中文字）", run: () => cutBlockText(b) },
      { label: menuSelectedText ? "复制" : "复制整段文字", run: () => copyBlockText(b) },
      { label: "粘贴", run: () => pasteIntoBlock(b) },
      "-"
    );
    if (menuTextRange) {
      items.push(
        { label: "加粗", run: () => fmtApply("bold") },
        { label: "斜体", run: () => fmtApply("italic") },
        { label: "下划线", run: () => fmtApply("underline") },
        { label: "删除线", run: () => fmtApply("strikeThrough") },
        "-",
        { label: "文字颜色…", run: () => pickColorDialog("ink", (c) => fmtApply("foreColor", c)) },
        { label: "高亮颜色…", run: () => pickColorDialog("hi", (c) => fmtApply("hiliteColor", c)) },
        { label: "清除格式", run: () => fmtCmd("removeFormat") },
        "-"
      );
    }
  }
  if (b.type === "text" || b.type === "todo") {
    const tg = Array.isArray(b.tags) ? b.tags.filter(Boolean) : [];
    items.push({ label: tg.length ? `标签（${tg.join("、")}）…` : "标签…", icon: "tag", run: () => openTagPicker(id) });
  }
  items.push(
    { label: "上移一层", icon: "chevron", run: () => reorder(b, 1) },
    { label: "下移一层", icon: "chevron", run: () => reorder(b, -1) },
    { label: "创建副本", icon: "plus", run: () => duplicateBlock(id) },
  );
  if (b.type === "table") {
    items.push(
      "-",
      { label: "导出为 CSV", icon: "download", run: () => emit("table-export", { block: b, kind: "csv" }) },
      { label: "导出为 Excel", icon: "download", run: () => emit("table-export", { block: b, kind: "xlsx" }) },
      { label: "重新选择源文件", icon: "refresh", run: () => emit("table-rebind", b) },
      { label: "重新解析（恢复格式/隐藏行列/日期）", icon: "refresh", run: async () => { if (await reparseEmbeddedTable(b)) renderCanvas(); } }
    );
    if ((b.sheets || []).length > 1) {
      items.push("-", { label: "显示全部工作表", icon: "table", run: () => { b.sheetMode = "all"; markDirty(); renderCanvas(); } });
      b.sheets.forEach((s, i) => {
        items.push({ label: `只显示：${s.name}`, run: () => { b.sheetMode = "single"; b.active = i; markDirty(); renderCanvas(); } });
      });
    }
  }
  if (b.type === "file") {
    const nm = b.name || "附件";
    items.push(
      "-",
      { label: "另存为…", icon: "download", run: () => saveAssetAs(b.asset, nm) },
      ...(!isAndroidPlatform() ? [{ label: "复制附件", icon: "copy", run: () => copyAssetClipboard(b.asset, nm) }] : []),
      { label: "用系统程序打开", icon: "file", run: () => openAssetWithSystem(b.asset) },
      { label: "整理文件为网格", icon: "grid", run: () => arrangeFilesGrid() }
    );
  }
  if (b.type === "doc") {
    const src = b.source?.asset || b.asset || "";
    items.push("-");
    if (src) {
      items.push(
        { label: "另存为…", icon: "download", run: () => saveAssetAs(src, b.name || "文档.docx") },
        ...(!isAndroidPlatform() ? [{ label: "复制附件", icon: "copy", run: () => copyAssetClipboard(src, b.name || "文档.docx") }] : []),
      );
    }
    items.push({ label: "整理文件为网格", icon: "grid", run: () => arrangeFilesGrid() });
  }
  if (b.type === "table" || b.type === "doc") {
    const on = previewEnabled(b);
    items.push(
      "-",
      {
        label: on ? "关闭预览（收成小卡片）" : "开启预览（显示内容）",
        icon: on ? "eyeoff" : "file",
        run: () => {
          if (on) {
            if (b.w > 124 && b.h > 102) b._cardSize = { w: b.w, h: b.h };
            b.preview = false;
          } else {
            b.preview = true;
            const saved = b._cardSize;
            if (saved && saved.w > 124) {
              b.w = saved.w;
              b.h = saved.h;
            } else {
              b.w = b.type === "doc" ? 620 : 860;
              b.h = b.type === "doc" ? 460 : 520;
            }
            delete b._cardSize;
            b.autoSized = false;
          }
          markDirty();
          renderCanvas();
        },
      }
    );
  }
  if (b.type === "grid") {
    const run = (act) => () => { if (gridCommand(b, act)) renderCanvas(); };
    items.push(
      "-",
      { label: "在上方插入文字", icon: "text", run: () => insertTextNear(b, "above") },
      { label: "在下方插入文字", icon: "text", run: () => insertTextNear(b, "below") },
      "-",
      { label: "末尾加一行", icon: "plus", run: run("add-row") },
      { label: "右侧加一列", icon: "plus", run: run("add-col") },
      { label: "删除最后一行", icon: "trash", run: run("del-row") },
      { label: "删除最后一列", icon: "trash", run: run("del-col") }
    );
  }
  items.push("-", { label: "删除块", icon: "trash", danger: true, run: () => deleteBlock(id) });
  showMenu(x, y, items);
}

/* 在某个块的上方/下方补一个文字块（表格块专用：表格铺满版心后，上下不容易点到空白） */
function insertTextNear(b, where) {
  const el = document.querySelector(`.block[data-id="${b.id}"]`);
  const h = el?.offsetHeight || b.h || 120;
  const x = b.x || 0;
  const y = where === "above" ? Math.max(0, (b.y || 0) - 56) : (b.y || 0) + h + 16;
  const nb = addBlock("text", { x, y }, { focus: true, html: "", fresh: true });
  if (nb) {
    const ed = document.querySelector(`.block[data-id="${nb.id}"] .b-text`);
    ed?.focus();
  }
}

function reorder(b, dir) {  const page = currentPage();
  const arr = page.blocks;
  const i = arr.indexOf(b);
  const j = clamp(i + dir, 0, arr.length - 1);
  if (i === j) return;
  pushUndo();
  arr.splice(i, 1);
  arr.splice(j, 0, b);
  markDirty();
  renderCanvas();
}

/* 页面高度随内容增长 */
export function growSheet() {
  const page = currentPage();
  if (!page) return;
  if (isFlowLayout()) {
    const box = $("#blocks");
    const sheet = $("#sheet");
    if (!sheet) return;
    const bottom = box ? box.offsetTop + box.scrollHeight : 0;
    const padB = parseFloat(getComputedStyle(sheet).paddingBottom) || 0;
    sheet.style.minHeight = `${Math.max(window.innerHeight - 76, bottom + padB + 40)}px`;
    return;
  }
  let bottom = 0;
  for (const b of page.blocks || []) {
    const el = document.querySelector(`.block[data-id="${b.id}"]`);
    const h = Math.max(el?.offsetHeight || 0, el?.scrollHeight || 0, b.h || 0);
    bottom = Math.max(bottom, (b.y || 0) + h);
  }
  const box = $("#blocks");
  if (box) bottom = Math.max(bottom, box.offsetTop + box.scrollHeight);
  const sheet = $("#sheet");
  // sheet 是 border-box：min-height 含底部内边距，得把它补回来，否则末尾的块会被纸张裁掉
  const padB = parseFloat(getComputedStyle(sheet).paddingBottom) || 0;
  const base = window.innerHeight - 76;
  sheet.style.minHeight = `${Math.max(base, bottom + padB + 40)}px`;
}
