import { numberingContext, renumber, alignRows, listKey, changeList, listTarget, styles } from "./lists.js";
/* 富文本格式行：固定在顶部工具栏下方，只在选中文字时出现
   ------------------------------------------------------------------
   格式全部走 richfmt.js 的纯 DOM 引擎，不再使用 document.execCommand：
   Android WebView 上 execCommand + styleWithCSS + 中文 fontName 会闪退，
   且部分环境静默失败导致「功能不可用」。  */
import { $, icon, debounce, toast } from "./util.js";
import * as rf from "./richfmt.js";
import { pushUndo } from "./store.js";

const FONTS = ["-apple-system", "PingFang SC", "微软雅黑", "宋体", "黑体", "楷体", "仿宋", "幼圆", "Arial", "Times New Roman", "Georgia", "Consolas"];
const SIZES = [10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 64, 72];
/* 预设色板：常用基准色 + 完整色相/灰阶；任意颜色用下方「RGB 调色盘」（R/G/B 滑杆 + 十六进制） */
const INK = [
  "#1c1c1e", "#0a84ff", "#ff3b30", "#ff9500", "#30d158", "#007aff", "#5e5ce6", "#8e8e93",
  "#000000", "#3a3a3c", "#636366", "#48484a", "#aeaeb2", "#c7c7cc", "#d1d1d6", "#ffffff",
  "#ff2d55", "#ff375f", "#ff6482", "#ffb340", "#ffc800", "#ffd60a", "#ffe620", "#a2845e",
  "#34c759", "#248a3d", "#a3e635", "#00c7be", "#64d2ff", "#32ade6", "#5ac8fa", "#2997ff",
  "#af52de", "#bf5af2", "#da8fff", "#d946ef", "#ec4899", "#7c3aed", "#78350f", "#166534",
];
const HI = [
  "transparent", "#fff3a3", "#ffd9a8", "#ffc9c9", "#b8f0cf", "#c3e6ff", "#e0d8ff", "#f8d4e8",
  "#fff9c4", "#ffe0b2", "#ffcdd2", "#c8e6c9", "#b3e5fc", "#d1c4e9", "#f8bbd0", "#ffe082",
  "#ffab91", "#ef9a9a", "#a5d6a7", "#81d4fa", "#b39ddb", "#f48fb1", "#fff176", "#ffd54f",
  "#ff8a65", "#e57373", "#66bb6a", "#4fc3f7", "#9575cd", "#f06292", "#ffd6a5", "#e9edc9",
];
const SYMBOLS = ["℃","±","×","÷","≈","≠","≤","≥","√","∑","π","①","②","③","④","⑤","→","←","↑","↓","★","☆","✓","✗","·","•","—","…","『』","【】","㎡","§","¶","‰","②","③"];

let row = null;
let colorPop = null;

/* 复制到剪贴板：navigator.clipboard 在部分 WebView / 非安全上下文不可用，退回隐藏 textarea 方案 */
async function copyPlain(text) {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return true; }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return !!ok;
  } catch { return false; }
}
/* 最近获得焦点的文字块编辑器：点击格式条时焦点可能已经离开编辑器（blur→body），
   但用户要格式化的就是刚才那个块；没有它，未选中文字时除少数几个命令外全部静默失效。 */
let lastEditor = null;
if (typeof document !== "undefined") {
  document.addEventListener("focusin", (e) => {
    const ed = e.target && e.target.closest && e.target.closest(".b-text[contenteditable]");
    if (ed) lastEditor = ed;
  }, true);
  document.addEventListener("selectionchange", () => {
    const sel = getSelection();
    if (!sel || !sel.rangeCount) return;
    const n = sel.anchorNode;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    const ed = el && el.closest && el.closest(".b-text[contenteditable]");
    if (ed) lastEditor = ed;
  });
}

/* 格式操作保护窗口：这段时间内编辑器即便 blur，也不重建 DOM（否则选区变孤儿→闪跳）。
   用一个递增的时间戳，blocks.js 的 blur 处理器会读取它。 */
export function markFmtBusy() {
  window.__fmtBusyUntil = Date.now() + 1200;
}

/* 应用一条格式命令；统一从 richfmt 的选区快照恢复，避免焦点/重绘破坏选区。
   没选中文字时（只是光标停在段落里）不再灰掉：改字号/颜色/字体等直接套到整块，
   和 OneNote「光标停着也能改格式」一致。 */
/* 这些命令没有选中文字时无从下手，给出提示而不是静默失败 */
const NEED_SELECTION = new Set(["superscript", "subscript", "__brush"]);

let lastInk = "#000000";
try {
  const saved = localStorage.getItem("inknote.lastInk");
  if (/^#[a-f0-9]{6}$/i.test(saved)) lastInk = saved;
} catch {}
function showInk() {
  document.documentElement.style.setProperty("--last-ink", lastInk);
}
showInk();

const alignment = { justifyLeft:"left", justifyCenter:"center", justifyRight:"right", justifyFull:"justify" };
document.addEventListener("beforeinput", e => {
  const key = { deleteContentBackward:"Backspace", deleteContentForward:"Delete", insertParagraph:"Enter" }[e.inputType];
  if (key && e.target.matches?.(".b-text")) listKey(e, key, pushUndo);
}, true);
document.addEventListener("keydown", e => {
  if (e.isComposing || !e.target.matches?.(".b-text")) return;
  if (["Backspace","Delete","Enter","Tab"].includes(e.key)) listKey(e, e.key, pushUndo);
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    const name = {l:"justifyLeft", e:"justifyCenter", r:"justifyRight", j:"justifyFull"}[e.key.toLowerCase()];
    if (name) { e.preventDefault(); cmd(name); }
  }
}, true);

function cmd(name, val, opt = null) {
  if (alignment[name]) return alignRows(alignment[name], pushUndo);
  markFmtBusy();
  const isSize = name === "__sizeUp" || name === "__sizeDown" || name === "__size";
  // Android WebView 上任何格式异常都必须吞掉：冒泡到原生层会直接闪退。
  try {
    // 格式走纯 DOM 引擎，不进浏览器原生 undo 栈——必须自己压一帧快照，
    // 否则编辑态 Ctrl+Z 交给浏览器时撤不回颜色/字号/粗体（用户反馈）。
    const sel = getSelection();
    const ed = (opt && opt.editor) || activeEditor();
    if (isSize && !ed) {
      toast("请先点进一个文字块（让光标在文字里），再调整字号", "err");
      return false;
    }
    // useSnap：弹层里的滑杆/输入框会暂时把焦点从文字块拿走，此时沿用打开弹层时固化的选区快照
    const useSnap = !!(opt && opt.useSnap);
    const hasSel = useSnap ? rf.active() : !!(sel.rangeCount && !sel.isCollapsed && ed);
    if (name === "__brush") {
      const target = listTarget();
      if (!target || target.range.collapsed || !target.range.toString() || !rf.capture(target.range)) {
        toast("请在一个文字块内选中要处理的文字");
        return false;
      }
      if (!rf.brushArmed()) {
        const picked = rf.formatBrush();
        toast(picked ? "已复制格式，选中目标文字再点格式刷。Esc 取消" : "所选文字没有可复制的格式");
        return picked;
      }
    }
    if (!hasSel && NEED_SELECTION.has(name)) {
      toast("请先选中一段文字再点这个按钮", "err");
      return false;
    }
    if (hasSel && !useSnap && !rf.capture()) return false;
    pushUndo();
    let ok = true;
    if (hasSel) {
      ok = rf.apply(name, val);
    } else if (name === "insertText") {
      // 日期 / 符号：光标模式直接插到光标处（不要求先选中文字）
      rf.insertAtCaret(ed, String(val ?? ""));
    } else {
      // 光标停在块里未选中文字：把这条格式套到当前整块（和 OneNote 一致），
      // 不再只对少数几个命令生效、其它按钮点了没反应。
      ok = rf.applyBlock(name, val, ed);
    }
    if (isSize && ok === false) {
      // 空文字块 / 选区异常：不再静默失败，明确告诉用户怎么让它生效
      toast("没有可调整的文字：先输入文字或选中一段文字，再调字号", "err");
      return false;
    }
    if (ok !== false && name === "foreColor" && parseCssRgb(val)) {
      const { r, g, b } = parseCssRgb(val);
      lastInk = rgbToHex(r, g, b);
      showInk();
      try { localStorage.setItem("inknote.lastInk", lastInk); } catch {}
    }
    syncDirty();
    // 标记"刚做过格式操作"：紧随其后的 Ctrl+Z 交给应用级 undo 撤这一帧。
    // 纯打字不设标记，仍走浏览器原生逐字撤回。
    window.__fmtUndoArmed = Date.now();
    return true;
  } catch (e) {
    if (isSize) { try { toast("字号调整失败，请重试", "err"); } catch {} }
    try { console.warn("fmt skipped:", name, e?.message || e); } catch {}
    return false;
  }
}

/* 光标停在文字块里（没选中）也算「可编辑」，格式行保持可用 */
function editing() {
  const a = document.activeElement;
  if (a && a.isContentEditable && a.closest && a.closest(".b-text")) return true;
  // 点过格式条 / 弹层后焦点可能落在 body 上，只要刚才操作的块还在页面上，格式条保持可用
  return !!(lastEditor && lastEditor.isConnected);
}

function activeEditor() {
  const focus = document.activeElement?.closest(".b-text[contenteditable]");
  if (focus) return focus;
  const sel = getSelection();
  if (sel.rangeCount && sel.anchorNode) {
    const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
    const found = el?.closest?.(".b-text[contenteditable]");
    if (found) return found;
  }
  return lastEditor && lastEditor.isConnected ? lastEditor : null;
}

/* 只有真正选中了非空文字才显示格式行 */
function textSelected() {
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return false;
  const node = sel.anchorNode;
  if (!node) return false;
  const el = node.nodeType === 1 ? node : node.parentElement;
  return !!el?.closest?.(".b-text[contenteditable]");
}

function syncDirty() {
  const ed = activeEditor();
  if (ed) ed.dispatchEvent(new Event("input", { bubbles: true }));
}

/** 弹层挂在 body 上按按钮位置定位：手机端格式条有 overflow-x:auto，
 *  挂在条里会被裁掉（表现为「点颜色没反应 / 改不了颜色」）。 */
function placePop(pop, anchor) {
  document.body.appendChild(pop);
  pop.style.position = "fixed";
  pop.style.right = "auto";
  const a = (anchor && anchor.getBoundingClientRect) ? anchor : row;
  const r = a.getBoundingClientRect();
  const w = pop.offsetWidth || 220;
  const h = pop.offsetHeight || 160;
  let top = r.bottom + 6;
  if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6); // 靠底部就往上开
  // 「更多格式」面板较宽：右边缘对齐触发按钮（⋯ 在格式栏靠右），其余弹层左对齐
  const wantLeft = pop.classList.contains("fmt-more-pop") ? r.right - w : r.left;
  const left = Math.min(Math.max(8, wantLeft), Math.max(8, window.innerWidth - w - 8));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

/* ---------- 颜色工具：解析当前颜色 → RGB 调色盘初值 ---------- */
function rgbToHex(r, g, b) {
  const h = (n) => Math.max(0, Math.min(255, Math.round(Number(n) || 0))).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}
function parseCssRgb(str) {
  const s = String(str || "").trim().toLowerCase();
  if (!s || s === "transparent") return null;
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (h.length === 3) return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16) };
    if (h.length === 6) return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
    return null;
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (!m) return null;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length >= 4 && parts[3] === 0) return null;
  return { r: Math.round(parts[0]), g: Math.round(parts[1]), b: Math.round(parts[2]) };
}
function colorInitialRgb(kind) {
  const fallback = kind === "ink" ? { r: 28, g: 28, b: 30 } : { r: 255, g: 243, b: 163 };
  const sel = getSelection();
  if (!sel || !sel.rangeCount || !sel.anchorNode) return fallback;
  const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
  if (!el) return fallback;
  try {
    const cs = getComputedStyle(el);
    const c = parseCssRgb(kind === "ink" ? cs.color : cs.backgroundColor);
    return c || fallback;
  } catch { return fallback; }
}
const hexNormalize = (v) => {
  let s = String(v || "").trim();
  if (s && !s.startsWith("#")) s = "#" + s;
  if (/^#[0-9a-fA-F]{3}$/.test(s)) s = "#" + s.slice(1).split("").map((c) => c + c).join("");
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : "";
};

function openColorPop(kind, anchor) {
  closeColorPop();
  // 打开颜色弹层时固化选区（之后滑杆/输入框可能把焦点暂时拿走）
  try { markFmtBusy(); if (textSelected()) rf.capture(); } catch {}
  const colors = kind === "ink" ? INK : HI;
  const init = kind === "ink" ? parseCssRgb(lastInk) : colorInitialRgb(kind);
  const initHex = rgbToHex(init.r, init.g, init.b);
  colorPop = document.createElement("div");
  colorPop.className = "fmt-colorpop";
  const swatches = colors
    .map((c) => {
      const bg = c === "transparent" ? "transparent" : c;
      return `<button class="fmt-swatch${c === "transparent" ? " is-none" : ""}" data-c="${c}" style="background:${bg}" title="${c === "transparent" ? "无高亮" : c}" aria-label="${c === "transparent" ? "无高亮" : c}"></button>`;
    })
    .join("");
  const row = (ch, label) =>
    `<div class="fmt-rgb-row"><span class="fmt-rgb-lb">${label}</span>` +
    `<input class="fmt-rgb-range" type="range" min="0" max="255" step="1" data-ch="${ch}" value="${init[ch]}" aria-label="${label} 通道" />` +
    `<input class="fmt-rgb-num" type="number" min="0" max="255" step="1" data-num="${ch}" value="${init[ch]}" aria-label="${label} 数值" /></div>`;
  colorPop.innerHTML =
    `<div class="fmt-cp-title">${kind === "ink" ? "文字颜色" : "高亮颜色"}</div>` +
    `<div class="fmt-cp-grid">${swatches}</div>` +
    `<div class="fmt-rgb">` +
    `<div class="fmt-rgb-title">RGB 调色盘</div>` +
    row("r", "R") + row("g", "G") + row("b", "B") +
    `<div class="fmt-rgb-foot">` +
    `<span class="fmt-rgb-prev"><i class="fmt-rgb-chip" style="background:${initHex}"></i><input class="fmt-rgb-hex" type="text" maxlength="7" value="${initHex}" spellcheck="false" aria-label="十六进制颜色" /></span>` +
    `<button type="button" class="fmt-rgb-apply" title="把调好的颜色应用到选中文字">应用</button>` +
    `</div></div>`;
  placePop(colorPop, anchor);

  const val = { r: init.r, g: init.g, b: init.b };
  const chip = colorPop.querySelector(".fmt-rgb-chip");
  const hexI = colorPop.querySelector(".fmt-rgb-hex");
  const ranges = [...colorPop.querySelectorAll(".fmt-rgb-range")];
  const nums = [...colorPop.querySelectorAll(".fmt-rgb-num")];
  const applySwatch = (c) => {
    markFmtBusy();
    cmd(kind === "ink" ? "foreColor" : "hiliteColor", c === "transparent" ? "transparent" : c);
    closeColorPop();
  };
  const sync = (source) => {
    const hex = rgbToHex(val.r, val.g, val.b);
    if (source !== "r") colorPop.querySelector('.fmt-rgb-range[data-ch="r"]').value = val.r;
    ranges.forEach((r) => { if (source !== r.dataset.ch) r.value = val[r.dataset.ch]; });
    nums.forEach((n) => { if (n !== document.activeElement || source !== n.dataset.num) n.value = val[n.dataset.num]; });
    if (source !== "hex") hexI.value = hex;
    chip.style.background = hex;
  };
  const setVal = (ch, raw, source) => {
    const n = Math.max(0, Math.min(255, Math.round(Number(raw) || 0)));
    val[ch] = n;
    sync(source);
  };
  ranges.forEach((r) => {
    r.addEventListener("input", () => setVal(r.dataset.ch, r.value, r.dataset.ch));
  });
  nums.forEach((n) => {
    n.addEventListener("input", () => {
      if (n.value === "") return;
      setVal(n.dataset.num, n.value, n.dataset.num);
    });
    n.addEventListener("change", () => { n.value = val[n.dataset.num]; sync(n.dataset.num); });
  });
  hexI.addEventListener("input", () => {
    const h = hexNormalize(hexI.value);
    if (!h) return;
    const c = parseCssRgb(h);
    if (!c) return;
    val.r = c.r; val.g = c.g; val.b = c.b;
    sync("hex");
  });
  const applyCurrent = (src) => {
    const hex = hexNormalize(hexI.value) || rgbToHex(val.r, val.g, val.b);
    hexI.value = hex;
    markFmtBusy();
    const useSnap = rf.active();
    cmd(kind === "ink" ? "foreColor" : "hiliteColor", hex, useSnap ? { useSnap: true } : null);
    closeColorPop();
  };
  hexI.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); applyCurrent(); }
  });
  colorPop.querySelector(".fmt-rgb-apply").addEventListener("click", (e) => { e.stopPropagation(); applyCurrent(); });

  // 滑杆/输入框/按钮按下时：延长格式保护窗口，避免编辑器 blur 重建 DOM 把选区变孤儿
  colorPop.addEventListener("pointerdown", () => markFmtBusy());
  colorPop.addEventListener("mousedown", () => markFmtBusy());
  colorPop.addEventListener("focusin", () => markFmtBusy());

  colorPop.querySelectorAll(".fmt-swatch").forEach((sw) => {
    sw.onmousedown = (e) => { e.preventDefault(); markFmtBusy(); };
    sw.onpointerdown = (e) => { e.preventDefault(); markFmtBusy(); };
    sw.onclick = (e) => { e.stopPropagation(); applySwatch(sw.dataset.c); };
  });
}

function openSymbolPop(anchor) {
  closeColorPop();
  colorPop = document.createElement("div");
  colorPop.className = "fmt-colorpop";
  colorPop.innerHTML =
    `<div class="fmt-cp-title">插入符号</div>` +
    `<div class="fmt-sym-grid">${SYMBOLS.map((sy) => `<button class="fmt-sym">${sy}</button>`).join("")}</div>`;
  placePop(colorPop, anchor);
  colorPop.querySelectorAll(".fmt-sym").forEach((b) => {
    b.onmousedown = (e) => { e.preventDefault(); markFmtBusy(); };
    b.onpointerdown = (e) => { e.preventDefault(); markFmtBusy(); };
    b.onclick = (e) => {
      e.stopPropagation();
      cmd("insertText", b.textContent);
      closeColorPop();
    };
  });
}

function closeColorPop() {
  if (colorPop) { colorPop.remove(); colorPop = null; }
}

document.addEventListener("keydown", (e) => {
  // Ctrl+] / Ctrl+[：放大一号 / 缩小一号（Word 习惯），只在文字块编辑 / 有选区时生效
  if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === "]" || e.key === "[")) {
    if (editing() || textSelected()) {
      e.preventDefault();
      e.stopPropagation();
      cmd(e.key === "]" ? "__sizeUp" : "__sizeDown");
    }
    return;
  }
  if (e.key === "Escape" && rf.brushArmed() && !e.isComposing) {
    rf.cancelBrush();
    closeMorePop();
    e.stopPropagation();
    toast("已取消格式刷");
    return;
  }
  if (e.key === "Escape" && morePop) { e.stopPropagation(); closeMorePop(); }
}, true);

// 点弹层外面就关掉（原来靠 refresh() 在失焦时关，会把正在挑颜色的弹层误关）
document.addEventListener("pointerdown", (e) => {
  const inBtn = !!(e.target.closest && e.target.closest(".fmt-btn"));
  if (colorPop && !colorPop.contains(e.target) && !inBtn) closeColorPop();
  if (morePop && !morePop.contains(e.target) && !(e.target.closest && e.target.closest('[data-c="__more"]'))) closeMorePop();
}, true);

// 面板里改完下拉后要不要保持选区：click 已在按钮/下拉处理里 preventDefault，这里无需额外处理

/* 常驻按钮只留最常用的 8 个 + 2 个下拉；其余收进「⋯ 更多」分组面板（文字 / 段落 / 插入），
   避免 31 个按钮把格式栏挤成一条“工具栏墙”。所有 31 项功能仍全部可达。 */
const TPL = `
    <select class="fmt-sel" data-f="block" title="样式" style="max-width:74px">
      <option value="">样式</option>
      <option value="p">正文</option>
      <option value="h1">标题 1</option>
      <option value="h2">标题 2</option>
      <option value="h3">标题 3</option>
    </select>
    <button class="fmt-btn fmt-step" data-c="__sizeDown" title="缩小一号（Ctrl+[）">A−</button>
    <select class="fmt-sel fmt-size-sel" data-f="size" title="字号大小（px）">
      <option value="">字号</option>
      ${SIZES.map((s) => `<option value="${s}">${s} px</option>`).join("")}
    </select>
    <button class="fmt-btn fmt-step" data-c="__sizeUp" title="放大一号（Ctrl+]）">A+</button>
    <i class="fmt-sep"></i>
    ${[["bold","bold","加粗 (Ctrl+B)"],["italic","italic","斜体 (Ctrl+I)"],["underline","underline","下划线 (Ctrl+U)"]]
      .map(([c,ic,t]) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`).join("")}
    <button class="fmt-btn" data-c="ink" title="应用上次使用的文字颜色">${icon("color")}</button>
    <button class="list-arrow" data-c="inkPalette" title="选择文字颜色" aria-label="选择文字颜色">▾</button>
    <button class="fmt-btn" data-c="hilite" title="高亮颜色">${icon("hilite")}</button>
    <i class="fmt-sep"></i>
    <button class="fmt-btn" data-c="insertUnorderedList" title="项目符号">${icon("ul")}</button>
    <button class="list-arrow" data-list="ul" title="项目符号样式" aria-label="项目符号样式" aria-haspopup="true">▾</button>
    <button class="fmt-btn" data-c="insertOrderedList" title="编号列表">${icon("ol")}</button>
    <button class="list-arrow" data-list="ol" title="编号列表样式" aria-label="编号列表样式" aria-haspopup="true">▾</button>
    <button class="fmt-btn fmt-more-btn" data-c="__more" title="更多格式（字体 / 段落 / 插入）" aria-haspopup="true">⋯</button>
  `;

/* 手机端底部格式条：只留最高频的 8 项（A− / 字号 / A+ / B / I / U / 文字色 / 更多），
   触控目标 44px；样式、高亮、列表、字体、对齐等全部在「⋯ 更多」面板里（已补入样式与高亮） */
const TPL_M = `
    <button class="fmt-btn fmt-step" data-c="__sizeDown" title="缩小一号">A−</button>
    <select class="fmt-sel fmt-size-sel" data-f="size" title="字号大小（px）">
      <option value="">字号</option>
      ${SIZES.map((s) => `<option value="${s}">${s} px</option>`).join("")}
    </select>
    <button class="fmt-btn fmt-step" data-c="__sizeUp" title="放大一号">A+</button>
    <i class="fmt-sep"></i>
    ${[["bold","bold","加粗"],["italic","italic","斜体"],["underline","underline","下划线"]]
      .map(([c,ic,t]) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`).join("")}
    <button class="fmt-btn" data-c="ink" title="应用上次文字颜色，在更多格式中选色">${icon("color")}</button>
    <button class="fmt-btn fmt-more-btn" data-c="__more" title="更多格式（样式 / 字体 / 高亮 / 列表 / 对齐 / 插入）" aria-haspopup="true">⋯</button>
  `;

const btnT = (c, ic, t) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`;

/* 「更多格式」面板：图标/字符 + 中文名的小卡片，点完不收起面板，可连续套用多种格式 */
const chip = (c, ico, label, title) => `<button class="fmt-btn fmt-chip" data-c="${c}" title="${title}"><span class="fc-ico">${ico}</span><span class="fc-lb">${label}</span></button>`;
const iconChip = (c, ic, label, title) => `<button class="fmt-btn fmt-chip" data-c="${c}" title="${title}"><span class="fc-ico">${icon(ic)}</span><span class="fc-lb">${label}</span></button>`;

const MORE_TPL = `
    <div class="fmt-mg">
      <div class="fmt-mg-title">文字</div>
      <div class="fmt-mg-row">
        <label class="fmt-field"><span>字体</span>
          <select class="fmt-sel" data-f="font" title="字体">
            <option value="">默认字体</option>
            ${FONTS.map((f) => `<option value="${f}">${f}</option>`).join("")}
          </select>
        </label>
        <label class="fmt-field"><span>字号</span>
          <select class="fmt-sel" data-f="size" title="字号">
            <option value="">默认字号</option>
            ${SIZES.map((s) => `<option value="${s}">${s} px</option>`).join("")}
          </select>
        </label>
        ${chip("__sizeUp", "A↑", "放大一号", "放大一号（字号 +1 档，Ctrl+]）")}
        ${chip("__sizeDown", "A↓", "缩小一号", "缩小一号（字号 −1 档，Ctrl+[）")}
        ${iconChip("ink", "color", "文字色", "文字颜色")}
        ${iconChip("hilite", "hilite", "高亮", "高亮颜色")}
        ${iconChip("strikeThrough", "strike", "删除线", "删除线")}
        ${chip("superscript", "x²", "上标", "上标")}
        ${chip("subscript", "x₂", "下标", "下标")}
        ${chip("__caseLower", "Aa", "小写", "更改大小写：小写")}
        ${iconChip("removeFormat", "clearfmt", "清格式", "清除格式")}
        ${chip("__brush", "🖌", "格式刷", "格式刷（点两次：取样式→套用）")}
        ${chip("__border", "▣", "边框", "边框")}
        ${chip("__shading", "▨", "底纹", "段落底纹")}
        ${chip("__cut", "✂", "剪切", "剪切 (Ctrl+X)")}
        ${chip("__copy", "⧉", "复制", "复制 (Ctrl+C)")}
      </div>
    </div>
    <div class="fmt-mg">
      <div class="fmt-mg-title">段落</div>
      <div class="fmt-mg-row">
        <label class="fmt-field"><span>样式</span>
          <select class="fmt-sel" data-f="block" title="段落样式">
            <option value="p">正文</option>
            <option value="h1">标题 1</option>
            <option value="h2">标题 2</option>
            <option value="h3">标题 3</option>
          </select>
        </label>
        <label class="fmt-field"><span>行距</span>
          <select class="fmt-sel" data-f="lh" title="行距">
            <option value="">默认</option>
            <option value="1.5">1.5 倍</option>
            <option value="1.75">1.75 倍</option>
            <option value="2">2 倍</option>
            <option value="2.5">2.5 倍</option>
          </select>
        </label>
        <button class="fmt-chip" data-list="ul">• 项目符号 ▾</button>
        <button class="fmt-chip" data-list="ol">1. 编号 ▾</button>
        ${iconChip("__multilevel", "ul", "多级列表", "多级列表")}
        ${iconChip("outdent", "outdent", "减少缩进", "减少缩进")}
        ${iconChip("indent", "indent", "增加缩进", "增加缩进")}
        ${chip("__sort", "A↓", "排序", "排序（选中多行）")}
        ${chip("__paraMarks", "¶", "段落标记", "显示/隐藏段落标记 ¶")}
        ${iconChip("justifyLeft", "alignl", "左对齐", "左对齐 (Ctrl+L)")}
        ${iconChip("justifyCenter", "alignc", "居中", "居中 (Ctrl+E)")}
        ${iconChip("justifyRight", "alignr", "右对齐", "右对齐 (Ctrl+R)")}
        ${iconChip("justifyFull", "alignl", "两端", "两端对齐 (Ctrl+J)")}
        ${chip("__distribute", "⇔", "分散对齐", "分散对齐")}
      </div>
    </div>
    <div class="fmt-mg">
      <div class="fmt-mg-title">插入</div>
      <div class="fmt-mg-row">
        ${chip("datetime", "📅", "日期时间", "插入当前日期时间")}
        ${chip("symbol", "Ω", "特殊符号", "插入符号（℃ ± × ÷ ≤ ≥ √ 等）")}
      </div>
    </div>
  `;

let morePop = null;
function closeMorePop() {
  if (morePop) { morePop.remove(); morePop = null; }
}
/** 「更多格式」面板：挂到 body 上按锚点定位（与颜色弹层同一套定位逻辑），
 *  里面复用同一批 data-c / data-f 控件，bindBar 统一绑定事件。 */
function openMorePop(anchor) {
  closeColorPop();
  closeMorePop();
  morePop = document.createElement("div");
  morePop.className = "fmt-more-pop";
  morePop.innerHTML = MORE_TPL;
  placePop(morePop, anchor);
  bindBar(morePop);
  markBtns(morePop);
  // 面板保持打开：可连续点多个格式按钮 / 改多个下拉，点面板外、按 Esc 或再点「⋯」才收起
}

function openLists(anchor, kind) {
  const target = listTarget();
  if (!target) return toast("请先点进要编辑的段落");
  const bounds = anchor.getBoundingClientRect();
  closeMorePop();
  closeColorPop();
  const pop = morePop = document.createElement("div");
  pop.className = "fmt-more-pop list-gallery";
  const heading = document.createElement("strong");
  heading.textContent = kind === "ul" ? "项目符号" : "编号";
  pop.append(heading);
  for (const [value, sample, label] of [...styles[kind], ["none", "—", "取消列表"]]) {
    const option = document.createElement("button");
    option.type = "button";
    option.title = label;
    const preview = document.createElement("b");
    preview.textContent = sample;
    option.append(preview, label);
    option.onmousedown = e => e.preventDefault();
    option.onclick = () => {
      markFmtBusy();
      closeMorePop();
      changeList(target, kind, value, pushUndo);
    };
    pop.append(option);
  }
  const counter = kind === "ol" && numberingContext(target);
  if (counter) {
    for (const restart of [true, false]) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = restart ? "从 1 重新开始" : "继续上一编号";
      button.title = button.textContent;
      button.disabled = !restart && !counter.canContinue;
      if (button.disabled) button.title = "当前文本块中没有可接续的编号";
      button.onmousedown = e => e.preventDefault();
      button.onclick = () => {
        markFmtBusy();
        closeMorePop();
        renumber(target, restart, pushUndo);
      };
      pop.append(button);
    }
  }
  placePop(pop, { getBoundingClientRect: () => bounds });
}

function bindBar(box) {
  if (!box || box.dataset.bound) return;
  box.dataset.bound = "1";
  box.querySelectorAll("[data-list]").forEach(btn => {
    btn.onmousedown = btn.onpointerdown = e => { e.preventDefault(); markFmtBusy(); };
    btn.onclick = e => { e.stopPropagation(); openLists(btn, btn.dataset.list); };
  });
  box.querySelectorAll('.fmt-btn, [data-c="inkPalette"]').forEach((btn) => {
    // 触屏上 blur 由 pointerdown 触发，只挡 mousedown 不够；两种都挡住才能保住选区
    const keepFocus = (e) => { e.preventDefault(); markFmtBusy(); if (textSelected()) rf.capture(); };
    btn.onmousedown = keepFocus;
    btn.onpointerdown = keepFocus;
    btn.onclick = (e) => {
      e.stopPropagation();
      const c = btn.dataset.c;
      if (c === "insertUnorderedList" || c === "insertOrderedList") {
        markFmtBusy();
        if (!changeList(listTarget(), c === "insertOrderedList" ? "ol" : "ul", null, pushUndo))
          toast("请先点进要编辑的段落");
        return;
      }
      if (c === "__more") {
        if (morePop) closeMorePop(); else openMorePop(btn);
        return;
      }
      closeColorPop();
      let ok = true;
      if (c === "inkPalette") { openColorPop("ink", btn); return; }
      if (c === "ink" && (box.id === "fmt-row" || box.id === "m-fmt")) { cmd("foreColor", lastInk); return; }
      if (c === "hilite" || c === "ink") { openColorPop(c, btn); return; }
      if (c === "__copy") {
        const sel = String(getSelection() || "");
        if (sel) copyPlain(sel).then((ok) => toast(ok ? "已复制" : "复制失败", ok ? "ok" : "err"));
        else toast("请先选中文字", "err");
      } else if (c === "__cut") {
        const sel = String(getSelection() || "");
        if (sel) {
          copyPlain(sel);
          cmd("insertText", ""); // 删除选中内容（走纯 DOM 引擎）
          toast("已剪切", "ok");
        } else toast("请先选中文字", "err");
      } else if (c === "removeFormat") { cmd("removeFormat"); }
      else if (c === "datetime") {
        const d = new Date(), pad = (n) => String(n).padStart(2, "0");
        cmd("insertText", `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`);
      } else if (c === "symbol") { openSymbolPop(btn); return; }
      else ok = cmd(c);
      markBtns(box);
      syncSize(box);
    };
  });

  box.querySelectorAll(".fmt-sel").forEach((sel) => {
    // 下拉框会夺走焦点、触发编辑器 blur 与 DOM 重建；在 mousedown/pointerdown 当下先固化选区快照
    const captureSel = (e) => { e.stopPropagation(); markFmtBusy(); if (textSelected()) rf.capture(); };
    sel.onmousedown = captureSel;
    sel.onpointerdown = captureSel;
    sel.onchange = () => {
      const v = sel.value;
      let ok = true;
      if (v) {
        if (sel.dataset.f === "font") ok = cmd("fontName", v);
        else if (sel.dataset.f === "size") ok = cmd("__size", Number(v));
        else if (sel.dataset.f === "block") ok = cmd("formatBlock", v);
        else if (sel.dataset.f === "lh") ok = cmd("__lh", v);
      }
      if (sel.dataset.f === "size") {
        syncSize(box);
        return;
      }
      sel.selectedIndex = 0;
    };
  });
}

/* 当前选区的实际字号（px）：直接问格式引擎（按选区内第一个文本节点的计算样式，
   不会在选区起点落在元素边界时读到外层旧字号），无选区时退回光标所在节点 */
function currentFontPx() {
  const viaEngine = rf.currentPx();
  if (viaEngine != null) return viaEngine;
  const sel = getSelection();
  let el = null;
  if (sel && sel.rangeCount && sel.anchorNode) {
    el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
  }
  const ed = activeEditor();
  if ((!el || !ed || !ed.contains(el)) && ed) el = ed;
  if (!el) return null;
  try {
    const px = parseFloat(getComputedStyle(el).fontSize || "");
    return Number.isFinite(px) ? Math.round(px * 10) / 10 : null;
  } catch { return null; }
}

/* 字号下拉显示当前字号；不在常用档位时临时补一个当前值选项 */
function syncSize(box) {
  if (!box) return;
  const px = currentFontPx();
  box.querySelectorAll('.fmt-sel[data-f="size"]').forEach((sel) => {
    sel.querySelectorAll('option[data-cur="1"]').forEach((o) => o.remove());
    if (px == null) { sel.selectedIndex = 0; return; }
    const v = String(px);
    let opt = [...sel.options].find((o) => o.value === v);
    if (!opt) {
      opt = new Option(`${px} px`, v);
      opt.dataset.cur = "1";
      sel.appendChild(opt);
    }
    sel.value = v;
  });
}

function build() {
  if (row) return;
  row = $("#fmt-row");
  const m = $("#m-fmt");
  if (row) { row.innerHTML = TPL; bindBar(row); bindOffHint(row); }
  if (m) { m.innerHTML = TPL_M; bindBar(m); bindOffHint(m); }
}

/* 灰掉的格式条：点击时给出明确提示，而不是「点了没反应」 */
function bindOffHint(bar) {
  if (!bar || bar.dataset.hintBound) return;
  bar.dataset.hintBound = "1";
  bar.addEventListener("click", () => {
    if (bar.classList.contains("is-off")) toast("先点进一个文字块（或选中一段文字），再用格式按钮", "err");
  });
}

function markBtns(box) {
  const bar = box || row;
  if (!bar || bar.classList.contains("is-off")) return;
  bar.querySelectorAll(".fmt-btn[data-c]").forEach((btn) => {
    const c = btn.dataset.c;
    let on = false;
    try {
      if (c === "__brush") on = rf.brushArmed();
      else if (c === "bold") on = rf.query("fontWeight", ["bold", "700", "600"]);
      else if (c === "italic") on = rf.query("fontStyle", ["italic", "oblique"]);
      else if (c === "underline") on = rf.query("textDecorationLine", ["underline"]);
      else if (c === "strikeThrough") on = rf.query("textDecorationLine", ["line-through"]);
      else on = false; // 不再用 document.queryCommandState：execCommand 家族 API 在 Android WebView 上不稳定
    } catch {}
    btn.classList.toggle("is-on", !!on);
  });
  syncSize(bar);
}

/** 只切「可用/变灰」两种状态，始终占着同一块位置 —— 界面不会因为选词而跳 */
function setEnabled(on) {
  if (!row) return;
  row.classList.toggle("is-off", !on);
  row.querySelectorAll(".fmt-btn, .list-arrow").forEach((b) => { b.disabled = !on; b.style.pointerEvents = on ? "" : "none"; });
  row.querySelectorAll(".fmt-sel").forEach((s2) => { s2.disabled = !on; s2.style.pointerEvents = on ? "" : "none"; });
  row.title = on ? "" : "选中一段文字后可用";
}

function refresh() {
  build();
  const show = textSelected() || editing();
  if (textSelected()) rf.capture(); // 固化选区快照（含偏移），供下拉框夺焦点后恢复
  const mobile = window.innerWidth <= 640;
  const mbar = $("#m-fmt");
  if (mobile) {
    if (mbar) {
      mbar.hidden = !show;
      mbar.classList.toggle("is-off", !show);
      mbar.querySelectorAll(".fmt-btn").forEach((b) => (b.disabled = !show));
      mbar.querySelectorAll(".fmt-sel").forEach((s2) => (s2.disabled = !show));
      if (show) markBtns(mbar); // 同步加粗/斜体状态与当前字号
    }
  } else if (mbar) {
    mbar.hidden = true;
  }
  if (!show) closeMorePop();
  if (!row) return;
  setEnabled(show);
  if (show) markBtns(row);
}

export function initFormatBar(findBlock) {
  window.__findBlock = findBlock;
  document.addEventListener("selectionchange", debounce(refresh, 80));
  document.addEventListener("mouseup", debounce(refresh, 40));
  document.addEventListener("keyup", debounce(refresh, 100));
  refresh();
}

/* ---------- 供手机端返回键 / 视图切换调用：收起格式浮层 ---------- */
function closeFmtPopups() {
  let closed = false;
  if (morePop) { closeMorePop(); closed = true; }
  if (colorPop) { closeColorPop(); closed = true; }
  return closed;
}
function closeFmtUI() {
  const closed = closeFmtPopups();
  try { getSelection()?.removeAllRanges(); } catch {}
  const mbar = $("#m-fmt");
  if (mbar) mbar.hidden = true;
  const r = $("#fmt-row");
  if (r) r.classList.add("is-off");
  return closed;
}
window.__inknoteCloseFmtUI = closeFmtPopups; // 返回键：只关弹层，true 表示已消费这次返回
window.__inknoteHideFmtUI = closeFmtUI;     // 切换视图：弹层 + 底部格式条一起收
