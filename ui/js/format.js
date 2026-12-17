/* 富文本格式行：固定在顶部工具栏下方，只在选中文字时出现
   ------------------------------------------------------------------
   格式全部走 richfmt.js 的纯 DOM 引擎，不再使用 document.execCommand：
   Android WebView 上 execCommand + styleWithCSS + 中文 fontName 会闪退，
   且部分环境静默失败导致「功能不可用」。  */
import { $, icon, debounce, toast } from "./util.js";
import * as rf from "./richfmt.js";
import { pushUndo } from "./store.js";

const FONTS = ["-apple-system", "PingFang SC", "微软雅黑", "宋体", "黑体", "楷体", "仿宋", "幼圆", "Arial", "Times New Roman", "Georgia", "Consolas"];
const SIZES = [12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 64, 72];
const INK = ["#1c1c1e", "#0a84ff", "#ff3b30", "#ff9500", "#30d158", "#007aff", "#5e5ce6", "#8e8e93"];
const HI = ["#fff3a3", "#ffd9a8", "#ffc9c9", "#b8f0cf", "#c3e6ff", "#e0d8ff", "#f8d4e8", "transparent"];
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

function cmd(name, val) {
  markFmtBusy();
  // Android WebView 上任何格式异常都必须吞掉：冒泡到原生层会直接闪退。
  try {
    // 格式走纯 DOM 引擎，不进浏览器原生 undo 栈——必须自己压一帧快照，
    // 否则编辑态 Ctrl+Z 交给浏览器时撤不回颜色/字号/粗体（用户反馈）。
    pushUndo();
    const sel = getSelection();
    const ed = activeEditor();
    const hasSel = !!(sel.rangeCount && !sel.isCollapsed && ed);
    if (hasSel) {
      rf.capture();
      rf.apply(name, val);
    } else if (name === "insertText") {
      // 日期 / 符号：光标模式直接插到光标处（不要求先选中文字）
      rf.insertAtCaret(ed, String(val ?? ""));
    } else if (NEED_SELECTION.has(name)) {
      // 上下标 / 排序 / 格式刷 必须作用于一段文字：没选中时明确提示，不能点了没反应
      toast("请先选中一段文字再点这个按钮", "err");
      return;
    } else {
      // 光标停在块里未选中文字：把这条格式套到当前整块（和 OneNote 一致），
      // 不再只对少数几个命令生效、其它按钮点了没反应。
      rf.applyBlock(name, val, ed);
    }
    syncDirty();
    // 标记"刚做过格式操作"：紧随其后的 Ctrl+Z 交给应用级 undo 撤这一帧。
    // 纯打字不设标记，仍走浏览器原生逐字撤回。
    window.__fmtUndoArmed = Date.now();
  } catch (e) {
    try { console.warn("fmt skipped:", name, e?.message || e); } catch {}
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
  const ed = rf.currentEditor();
  if (ed && ed.isConnected) return ed;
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
  const left = Math.min(Math.max(8, r.left), Math.max(8, window.innerWidth - w - 8));
  pop.style.top = `${Math.round(top)}px`;
  pop.style.left = `${Math.round(left)}px`;
}

function openColorPop(kind, anchor) {
  closeColorPop();
  const colors = kind === "ink" ? INK : HI;
  colorPop = document.createElement("div");
  colorPop.className = "fmt-colorpop";
  colorPop.innerHTML =
    `<div class="fmt-cp-title">${kind === "ink" ? "文字颜色" : "高亮颜色"}</div>` +
    `<div class="fmt-cp-grid">${colors
      .map((c) => `<button class="fmt-swatch" data-c="${c}" style="background:${c === "transparent" ? "transparent" : c}" title="${c === "transparent" ? "无高亮" : c}"></button>`)
      .join("")}</div>` +
    `<label class="fmt-cp-custom">自定义<input type="color" value="${kind === "ink" ? "#0a84ff" : "#fff3a3"}"></label>`;
  placePop(colorPop, anchor);
  const apply = (c) => {
    cmd(kind === "ink" ? "foreColor" : "hiliteColor", c === "transparent" ? "transparent" : c);
    closeColorPop();
  };
  colorPop.querySelectorAll(".fmt-swatch").forEach((sw) => {
    sw.onmousedown = (e) => { e.preventDefault(); markFmtBusy(); };
    sw.onpointerdown = (e) => { e.preventDefault(); markFmtBusy(); };
    sw.onclick = (e) => { e.stopPropagation(); apply(sw.dataset.c); };
  });
  const picker = colorPop.querySelector('input[type="color"]');
  if (picker) {
    picker.onmousedown = (e) => { e.stopPropagation(); markFmtBusy(); };
    picker.oninput = (e) => { markFmtBusy(); cmd(kind === "ink" ? "foreColor" : "hiliteColor", e.target.value); };
    picker.onchange = () => closeColorPop();
  }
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

// 点弹层外面就关掉（原来靠 refresh() 在失焦时关，会把正在挑颜色的弹层误关）
document.addEventListener("pointerdown", (e) => {
  if (!colorPop) return;
  if (colorPop.contains(e.target)) return;
  if (e.target.closest && e.target.closest(".fmt-btn")) return;
  closeColorPop();
}, true);

const TPL = `
    <button class="fmt-btn" data-c="__cut" title="剪切 (Ctrl+X)" style="width:auto;padding:0 6px;font-size:12px">✂</button>
    <button class="fmt-btn" data-c="__copy" title="复制 (Ctrl+C)" style="width:auto;padding:0 6px;font-size:12px">⧉</button>
    <button class="fmt-btn" data-c="__brush" title="格式刷（点两次：取样式→套用）" style="width:auto;padding:0 6px;font-size:13px">🖌</button>
    <i class="fmt-sep"></i>
    <select class="fmt-sel" data-f="font" title="字体">
      <option value="">字体</option>
      ${FONTS.map((f) => `<option value="${f}">${f}</option>`).join("")}
    </select>
    <select class="fmt-sel" data-f="size" title="字号" style="max-width:60px">
      <option value="">字号</option>
      ${SIZES.map((s) => `<option value="${s}">${s}</option>`).join("")}
    </select>
    <button class="fmt-btn" data-c="__sizeUp" title="增大字号" style="width:auto;padding:0 5px;font-size:14px">A↑</button>
    <button class="fmt-btn" data-c="__sizeDown" title="减小字号" style="width:auto;padding:0 5px;font-size:11px">A↓</button>
    <select class="fmt-sel" data-f="block" title="样式" style="max-width:70px">
      <option value="">样式</option>
      <option value="p">正文</option>
      <option value="h1">标题 1</option>
      <option value="h2">标题 2</option>
      <option value="h3">标题 3</option>
    </select>
    <select class="fmt-sel" data-f="lh" title="行距" style="max-width:58px">
      <option value="">行距</option>
      <option value="1.5">1.5</option>
      <option value="1.75">1.75</option>
      <option value="2">2</option>
      <option value="2.5">2.5</option>
    </select>
    <i class="fmt-sep"></i>
    ${[["bold","bold","加粗 (Ctrl+B)"],["italic","italic","斜体 (Ctrl+I)"],["underline","underline","下划线 (Ctrl+U)"],["strikeThrough","strike","删除线"]]
      .map(([c,ic,t]) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`).join("")}
    <button class="fmt-btn" data-c="hilite" title="高亮颜色">${icon("hilite")}</button>
    <button class="fmt-btn" data-c="ink" title="文字颜色">${icon("color")}</button>
    <button class="fmt-btn" data-c="__caseLower" title="更改大小写：小写" style="width:auto;padding:0 5px;font-size:12px">Aa↓</button>
    <button class="fmt-btn" data-c="removeFormat" title="清除格式">${icon("clearfmt")}</button>
    <button class="fmt-btn" data-c="superscript" title="上标" style="width:auto;padding:0 5px;font-size:12px">x²</button>
    <button class="fmt-btn" data-c="subscript" title="下标" style="width:auto;padding:0 5px;font-size:12px">x₂</button>
    <button class="fmt-btn" data-c="__border" title="边框" style="width:auto;padding:0 5px;font-size:12px">▣</button>
    <i class="fmt-sep"></i>
    ${[["insertUnorderedList","ul","项目符号"],["insertOrderedList","ol","编号列表"],["__multilevel","ul","多级列表"],["outdent","outdent","减少缩进"],["indent","indent","增加缩进"]]
      .map(([c,ic,t]) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`).join("")}
    <button class="fmt-btn" data-c="__sort" title="排序（选中多行）" style="width:auto;padding:0 5px;font-size:11px">A↓</button>
    <button class="fmt-btn" data-c="__paraMarks" title="显示/隐藏段落标记 ¶" style="width:auto;padding:0 5px;font-size:13px">¶</button>
    <button class="fmt-btn" data-c="__shading" title="段落底纹" style="width:auto;padding:0 5px;font-size:12px">▨</button>
    <i class="fmt-sep"></i>
    ${[["justifyLeft","alignl","左对齐 (Ctrl+L)"],["justifyCenter","alignc","居中 (Ctrl+E)"],["justifyRight","alignr","右对齐 (Ctrl+R)"],["justifyFull","alignl","两端对齐 (Ctrl+J)"],["__distribute","alignl","分散对齐"]]
      .map(([c,ic,t]) => `<button class="fmt-btn" data-c="${c}" title="${t}">${icon(ic)}</button>`).join("")}
    <button class="fmt-btn" data-c="datetime" title="插入日期时间" style="width:auto;padding:0 6px;font-size:11px">日期</button>
    <button class="fmt-btn" data-c="symbol" title="插入符号" style="width:auto;padding:0 6px;font-size:11px">符号</button>
  `;

function bindBar(box) {
  if (!box || box.dataset.bound) return;
  box.dataset.bound = "1";
  box.querySelectorAll(".fmt-btn").forEach((btn) => {
    // 触屏上 blur 由 pointerdown 触发，只挡 mousedown 不够；两种都挡住才能保住选区
    const keepFocus = (e) => { e.preventDefault(); markFmtBusy(); if (textSelected()) rf.capture(); };
    btn.onmousedown = keepFocus;
    btn.onpointerdown = keepFocus;
    btn.onclick = (e) => {
      e.stopPropagation();
      const c = btn.dataset.c;
      closeColorPop();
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
      else cmd(c);
      markBtns(box);
    };
  });

  box.querySelectorAll(".fmt-sel").forEach((sel) => {
    // 下拉框会夺走焦点、触发编辑器 blur 与 DOM 重建；在 mousedown/pointerdown 当下先固化选区快照
    const captureSel = (e) => { e.stopPropagation(); markFmtBusy(); if (textSelected()) rf.capture(); };
    sel.onmousedown = captureSel;
    sel.onpointerdown = captureSel;
    sel.onchange = () => {
      const v = sel.value;
      if (v) {
        if (sel.dataset.f === "font") cmd("fontName", v);
        else if (sel.dataset.f === "size") cmd("__size", Number(v));
        else if (sel.dataset.f === "block") cmd("formatBlock", v);
        else if (sel.dataset.f === "lh") cmd("__lh", v);
      }
      sel.selectedIndex = 0;
    };
  });
}

function build() {
  if (row) return;
  row = $("#fmt-row");
  const m = $("#m-fmt");
  if (row) { row.innerHTML = TPL; bindBar(row); }
  if (m) { m.innerHTML = TPL; bindBar(m); }
}

function markBtns(box) {
  const bar = box || row;
  if (!bar || bar.classList.contains("is-off")) return;
  bar.querySelectorAll(".fmt-btn[data-c]").forEach((btn) => {
    const c = btn.dataset.c;
    let on = false;
    try {
      if (c === "bold") on = rf.query("fontWeight", ["bold", "700", "600"]);
      else if (c === "italic") on = rf.query("fontStyle", ["italic", "oblique"]);
      else if (c === "underline") on = rf.query("textDecorationLine", ["underline"]);
      else if (c === "strikeThrough") on = rf.query("textDecorationLine", ["line-through"]);
      else on = false; // 不再用 document.queryCommandState：execCommand 家族 API 在 Android WebView 上不稳定
    } catch {}
    btn.classList.toggle("is-on", !!on);
  });
}

/** 只切「可用/变灰」两种状态，始终占着同一块位置 —— 界面不会因为选词而跳 */
function setEnabled(on) {
  if (!row) return;
  row.classList.toggle("is-off", !on);
  row.querySelectorAll(".fmt-btn").forEach((b) => { b.disabled = !on; b.style.pointerEvents = on ? "" : "none"; });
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
    }
  } else if (mbar) {
    mbar.hidden = true;
  }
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
