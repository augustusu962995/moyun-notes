/* 纯 DOM 富文本格式引擎
   ------------------------------------------------------------------
   不使用 document.execCommand：Android WebView 上与 styleWithCSS + 中文
   fontName / formatBlock 组合会原生崩溃；部分 WebView 静默失败。

   选区用「文本偏移快照」保存：即使编辑器 blur 后 DOM 被 decorate() 重建，
   也能按字符偏移重建 Range，不再产生指向孤儿节点的失效选区。

   v1.3.58 重写内联样式引擎：
   - 旧实现每次字号/颜色/加粗都在选区外再包一层 <span>，点 N 次就嵌 N 层，
     还会把 <div> 整行包进 <span>（非法嵌套）→ 块被挤成窄条、字号越点越不生效。
   - 新实现按「文本节点」设置样式：能就地更新已覆盖的属性 span 就更新，
     否则只在文本节点外包一层；同时清掉内部会覆盖该属性的子样式，
     相邻同样式 span 自动合并，空 span 自动清除。重复点击不再增长 DOM。 */

let snap = null;

const INLINE_RE = /^(SPAN|FONT|B|STRONG|I|EM|U|S|STRIKE|SUB|SUP|MARK|A|CODE|SMALL|BIG)$/;
const BLOCK_RE = /^(DIV|P|H[1-6]|LI|UL|OL|BLOCKQUOTE|PRE|TABLE|TBODY|THEAD|TFOOT|TR|TD|TH|FIGURE|FIGCAPTION|SECTION|ARTICLE|HR|DL|DT|DD)$/;
const isInlineTag = (n) => n && n.nodeType === 1 && INLINE_RE.test(n.tagName);
const isBlockTag = (n) => n && n.nodeType === 1 && BLOCK_RE.test(n.tagName);
/** CSSStyleDeclaration 的 setProperty/getPropertyValue 只认 kebab-case（font-size），
 *  传驼峰（fontSize）会静默失败 → 统一在这里转换 */
const cssProp = (p) => (/[A-Z]/.test(String(p)) ? String(p).replace(/[A-Z]/g, (m) => "-" + m.toLowerCase()) : String(p));
const isPreservedSpan = (el) => {
  const cls = el.getAttribute("class") || "";
  return /(^|\s)(pg-link|tag|audio-ts)(\s|$)/.test(cls) || el.hasAttribute("data-page") || el.hasAttribute("data-ts");
};

function editorOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return el ? el.closest(".b-text[contenteditable]") : null;
}

function offsets(editor, range) {
  try {
    const pre = range.cloneRange();
    pre.selectNodeContents(editor);
    pre.setEnd(range.startContainer, range.startOffset);
    const start = pre.toString().length;
    return { start, end: start + range.toString().length };
  } catch {
    return { start: null, end: null };
  }
}

/** 捕获当前选区；可传入已有 Range（右键菜单场景） */
export function capture(range) {
  const sel = getSelection();
  const r = range || (sel.rangeCount ? sel.getRangeAt(0) : null);
  if (!r || r.collapsed) { snap = null; return null; }
  const editor = editorOf(r.commonAncestorContainer);
  if (!editor) { snap = null; return null; }
  snap = { editor, range: r.cloneRange(), ...offsets(editor, r) };
  return snap;
}

export function clear() { snap = null; }
export function active() { return !!snap; }
export function currentEditor() { return snap ? snap.editor : null; }

function fromOffsets(editor, start, end) {
  if (start == null || end == null || !editor || !editor.isConnected) return null;
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let node, acc = 0, sN = null, sO = 0, eN = null, eO = 0;
  while ((node = walker.nextNode())) {
    const len = node.data.length;
    if (!sN && start <= acc + len) { sN = node; sO = start - acc; }
    if (end <= acc + len) { eN = node; eO = end - acc; break; }
    acc += len;
  }
  if (!sN || !eN) return null;
  try {
    const r = document.createRange();
    r.setStart(sN, sO); r.setEnd(eN, eO);
    return r;
  } catch { return null; }
}

/** 取回可用 Range：原 Range 若已脱离文档，则按偏移重建 */
function liveRange() {
  if (!snap) return null;
  let r = snap.range;
  const c = r.startContainer;
  const connected = c.nodeType === 1 ? c.isConnected : (c.parentElement ? c.parentElement.isConnected : false);
  if (!connected || !snap.editor.isConnected) {
    r = fromOffsets(snap.editor, snap.start, snap.end);
    if (!r) return null;
    snap.range = r.cloneRange();
  }
  return r;
}

function selectRange(r) {
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

/** 改完 DOM 后按字符偏移恢复选区并刷新快照 */
function restoreByOffsets(ed, start, end) {
  let r = fromOffsets(ed, start, end);
  if (!r) {
    try { r = document.createRange(); r.selectNodeContents(ed); r.collapse(false); } catch { r = null; }
  }
  if (!r) return;
  try { selectRange(r); } catch {}
  const off = offsets(ed, r);
  snap = { editor: ed, range: r.cloneRange(), start: off.start, end: off.end };
}

/* ============================ 旧数据清洗 ============================ */

function unwrapEl(el) {
  const p = el.parentNode;
  if (!p) return;
  while (el.firstChild) p.insertBefore(el.firstChild, el);
  p.removeChild(el);
}

function styleKey(el) {
  const s = el.style;
  const arr = [];
  for (let i = 0; i < s.length; i++) arr.push(`${s[i]}:${s.getPropertyValue(s[i])}`);
  return arr.sort().join(";");
}

/** 把「内含块级元素」的内联元素拆开：<span>a<div>b</div>c</span> → <span>a</span><div><span>b</span></div><span>c</span> */
function splitInlineAtBlocks(el) {
  const parent = el.parentNode;
  if (!parent) return;
  const frag = document.createDocumentFragment();
  const bareSpan = el.tagName === "SPAN" && !el.attributes.length;
  let run = null;
  const flush = () => {
    if (!run) return;
    if (bareSpan) frag.appendChild(run);
    else { const shell = el.cloneNode(false); shell.appendChild(run); frag.appendChild(shell); }
    run = null;
  };
  for (const child of [...el.childNodes]) {
    if (child.nodeType === 1 && BLOCK_RE.test(child.tagName)) {
      flush();
      if (bareSpan) { frag.appendChild(child); continue; }
      const shell = el.cloneNode(false);
      while (child.firstChild) shell.appendChild(child.firstChild);
      child.appendChild(shell);
      frag.appendChild(child);
    } else {
      if (!run) run = document.createDocumentFragment();
      run.appendChild(child);
    }
  }
  flush();
  parent.replaceChild(frag, el);
}

function simplifyNode(node, isRoot) {
  for (const c of [...node.childNodes]) if (c.nodeType === 1) simplifyNode(c, false);
  if (isRoot) return;
  const tag = node.tagName;
  if (tag !== "SPAN" && tag !== "FONT") return;
  if (isPreservedSpan(node)) return;
  const hasStyle = !!(node.getAttribute("style") || "").trim();
  const hasAttr = [...node.attributes].some((a) => a.name !== "style");
  const hasMedia = !!node.querySelector("img,br,table,svg");
  if (!node.textContent.trim() && !hasMedia) { node.remove(); return; }
  if (!hasStyle && !hasAttr) { unwrapEl(node); return; }
  // 只有一层内联子元素、没有其它内容：把外层样式并入子元素（子元素自身值优先），去掉多余壳
  const meaningful = [...node.childNodes].filter((k) => k.nodeType === 1 || (k.nodeType === 3 && k.data.length));
  if (meaningful.length === 1 && meaningful[0].nodeType === 1 && isInlineTag(meaningful[0])) {
    const child = meaningful[0];
    if (!isPreservedSpan(child) && child.tagName !== "A") {
      if (hasStyle) {
        for (let i = 0; i < node.style.length; i++) {
          const prop = node.style[i];
          if (!child.style.getPropertyValue(prop)) {
            child.style.setProperty(prop, node.style.getPropertyValue(prop), node.style.getPropertyPriority(prop));
          }
        }
      }
      node.parentNode.replaceChild(child, node);
    }
  }
}

function mergeAdjacentSpans(node, dropEmptyDiv = false) {
  for (const c of [...node.childNodes]) if (c.nodeType === 1) mergeAdjacentSpans(c, dropEmptyDiv);
  let prev = null;
  for (const c of [...node.childNodes]) {
    if (c.nodeType === 3) {
      if (!c.data.length) { c.remove(); continue; }
      prev = null;
      continue;
    }
    if (c.nodeType !== 1) { prev = null; continue; }
    if (c.tagName === "SPAN" && prev && prev.tagName === "SPAN" && !isPreservedSpan(c) && !isPreservedSpan(prev)
      && prev.attributes.length === 1 && c.attributes.length === 1
      && prev.getAttribute("style") != null && c.getAttribute("style") != null
      && styleKey(prev) === styleKey(c)) {
      while (c.firstChild) prev.appendChild(c.firstChild);
      c.remove();
      continue;
    }
    // 空的无属性 div（旧版包裹产生的垃圾行）直接清掉；<div><br></div> 是真空行，保留
    if (dropEmptyDiv && c.tagName === "DIV" && !c.attributes.length && !c.childNodes.length && c !== node.lastChild) { c.remove(); continue; }
    prev = c;
  }
}

/** 清洗文字块 HTML：修复非法嵌套、折叠超深 span 链、合并同样式 span、清空壳
 *  旧版本点几十次字号留下的 49 层嵌套 → 渲染/编辑前自动还原成单层 span。 */
export function sanitizeHtml(html) {
  if (!html) return "";
  const root = document.createElement("div");
  root.innerHTML = String(html);
  const findBad = () => [...root.querySelectorAll("span,font,b,strong,i,em,u,s,strike,sub,sup,mark,a,code")]
    .find((el) => el.querySelector("div,p,h1,h2,h3,h4,h5,h6,li,ul,ol,blockquote,pre,table,figure"));
  for (let guard = 0; guard < 16; guard++) {
    const bad = findBad();
    if (!bad) break;
    splitInlineAtBlocks(bad);
  }
  simplifyNode(root, true);
  mergeAdjacentSpans(root, true);
  for (let guard = 0; guard < 16; guard++) {
    const bad = findBad();
    if (!bad) break;
    splitInlineAtBlocks(bad);
    simplifyNode(root, true);
    mergeAdjacentSpans(root, true);
  }
  return root.innerHTML;
}

/* ============================ 内联样式引擎 ============================ */

/** 文本节点在 range 内被覆盖的局部区间 [s, e)；不在范围内返回 null */
function coverOf(n, range) {
  const len = n.data.length;
  let a, b;
  try { a = range.comparePoint(n, 0); b = range.comparePoint(n, len); } catch { return null; }
  if (a === 1 || b === -1) return null;
  const s = range.startContainer === n ? range.startOffset : 0;
  const e = range.endContainer === n ? range.endOffset : len;
  if (e <= s) return null;
  return { s: Math.max(0, Math.min(s, len)), e: Math.max(0, Math.min(e, len)) };
}

/** 把范围内所有文本节点在选区边界切开，返回完全落在选区内的文本节点列表 */
function coveredTextNodes(editor, range) {
  const out = [];
  const w = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    if (!n.data.length) continue;
    const c = coverOf(n, range);
    if (!c) continue;
    let tn = n;
    if (c.e < tn.data.length) tn.splitText(c.e);
    if (c.s > 0) tn = tn.splitText(c.s);
    out.push(tn);
  }
  return out;
}

/** range 内第一个文本节点（用于读当前字号/状态，避免起点落在元素边界读到外层旧值） */
function firstTextInRange(range) {
  if (!range) return null;
  const root = range.commonAncestorContainer;
  if (root.nodeType === 3) return root.data.length ? root : null;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    if (!n.data.length) continue;
    if (coverOf(n, range)) return n;
  }
  return null;
}

function inlineAncestors(node, editor) {
  const arr = [];
  let n = node.nodeType === 1 ? node : node.parentElement;
  while (n && n !== editor && isInlineTag(n)) {
    arr.push(n);
    n = n.parentElement;
  }
  return arr;
}

function allCovered(el, coveredSet) {
  let any = false;
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode())) {
    if (!n.data.length) continue;
    any = true;
    if (!coveredSet.has(n)) return false;
  }
  return any;
}

function unwrapMatching(root, re) {
  [...root.querySelectorAll("b,strong,i,em,u,s,strike")].forEach((el) => {
    if (re.test(el.tagName) && !isPreservedSpan(el)) unwrapEl(el);
  });
}

/** 清除 root 内部会覆盖 prop 的样式/语义标签（值改为显式值后，内部旧值必须让位） */
function stripPropFrom(root, prop, value) {
  root.querySelectorAll("[style]").forEach((el) => {
    if (el.style.getPropertyValue(cssProp(prop))) el.style.removeProperty(cssProp(prop));
  });
  if (prop === "fontWeight") {
    const v = String(value).toLowerCase();
    if (v === "normal" || v === "400") unwrapMatching(root, /^(B|STRONG)$/);
  } else if (prop === "fontStyle") {
    if (String(value).toLowerCase() === "normal") unwrapMatching(root, /^(I|EM)$/);
  } else if (prop === "textDecorationLine" || prop === "textDecoration") {
    if (/none/i.test(String(value))) unwrapMatching(root, /^(U|S|STRIKE)$/);
  }
}

/** 「回到默认」的值：套用后若该 span 只剩这些属性，直接移除属性（不留空壳 span） */
const NEUTRAL = {
  fontWeight: ["normal", "400"],
  fontStyle: ["normal"],
  textDecorationLine: ["none"],
};
function isNeutralVal(prop, value) {
  const list = NEUTRAL[prop];
  return !!list && list.includes(String(value).toLowerCase());
}

function applyPropToNode(tn, prop, value, ed, coveredSet) {
  // 1. 找最近的、已内联定义该属性的 span；若它的全部文字都在选区内 → 就地改值（不嵌套）
  let target = null;
  for (const el of inlineAncestors(tn, ed)) {
    if (el.style && el.style.getPropertyValue(cssProp(prop))) { target = el; break; }
  }
  if (target && allCovered(target, coveredSet)) {
    if (isNeutralVal(prop, value)) target.style.removeProperty(cssProp(prop));
    else target.style.setProperty(cssProp(prop), value);
    stripPropFrom(target, prop, value);
    return;
  }
  // 2. 原本没有任何该属性、要设的又是「默认值」→ 无需包一层
  if (!target && isNeutralVal(prop, value)) return;
  // 3. 否则只在该文本节点外包一层（不跨越 <div> 等块级行）
  const sp = document.createElement("span");
  sp.style.setProperty(cssProp(prop), value);
  tn.parentNode.insertBefore(sp, tn);
  sp.appendChild(tn);
}

/** 清理空 span、无属性 span、合并相邻同样式 span（让重复点击不残留垃圾节点） */
function cleanupInline(ed) {
  let guard = 0;
  while (guard++ < 3) {
    const spans = [...ed.querySelectorAll("span")];
    let changed = false;
    for (const sp of spans) {
      if (!sp.isConnected || isPreservedSpan(sp)) continue;
      const hasStyle = !!(sp.getAttribute("style") || "").trim();
      const hasAttr = [...sp.attributes].some((a) => a.name !== "style");
      const hasMedia = !!sp.querySelector("img,br,table,svg");
      if (!sp.textContent.trim() && !hasMedia) { sp.remove(); changed = true; continue; }
      if (!hasStyle && !hasAttr) { unwrapEl(sp); changed = true; }
    }
    if (!changed) break;
  }
  mergeAdjacentSpans(ed);
}

/** 给当前选区套一组内联样式（唯一入口：字号 / 颜色 / 加粗 / 字体…） */
export function inline(styleObj) {
  const r = liveRange();
  if (!r || !snap) return false;
  const ed = snap.editor;
  if (!ed || !ed.isConnected || r.collapsed) return false;
  const props = Object.keys(styleObj || {}).filter((k) => styleObj[k] != null && styleObj[k] !== "");
  if (!props.length) return false;
  try {
    const off = offsets(ed, r);
    const nodes = coveredTextNodes(ed, r);
    if (!nodes.length) return false;
    const coveredSet = new Set(nodes);
    for (const prop of props) {
      const value = String(styleObj[prop]);
      for (const tn of nodes) {
        if (!tn.isConnected) continue;
        applyPropToNode(tn, prop, value, ed, coveredSet);
      }
      cleanupInline(ed);
    }
    restoreByOffsets(ed, off.start, off.end);
    return true;
  } catch (e) {
    try { console.warn("inline skipped:", e?.message || e); } catch {}
    return false;
  }
}

function queryAncestorChain(prop, values) {
  const r = liveRange();
  if (!r || !snap) return false;
  const ed = snap.editor;
  const tn = firstTextInRange(r);
  let n = tn ? tn.parentElement : (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement);
  while (n && n !== ed) {
    if (isBlockTag(n)) break;
    const v = n.style ? n.style.getPropertyValue(cssProp(prop)) : "";
    if (v) {
      if (prop === "fontWeight") return v === "bold" || parseInt(v, 10) >= 600;
      if (prop === "fontStyle") return /italic|oblique/i.test(v);
      return values && values.length ? values.some((x) => v.toLowerCase().includes(String(x).toLowerCase())) : true;
    }
    if (prop === "fontWeight" && /^(B|STRONG|H[1-6])$/.test(n.tagName)) return true;
    if (prop === "fontStyle" && /^(I|EM)$/.test(n.tagName)) return true;
    if (prop === "textDecorationLine" && values) {
      if (values.includes("underline") && n.tagName === "U") return true;
      if (values.includes("line-through") && /^(S|STRIKE)$/.test(n.tagName)) return true;
    }
    n = n.parentElement;
  }
  return false;
}

export function query(prop, values) {
  try { return queryAncestorChain(prop, values); } catch { return false; }
}

export function toggle(prop, onVal, offVal, values) {
  const isOn = query(prop, values && values.length ? values : [onVal]);
  return inline({ [prop]: isOn ? offVal : onVal });
}

/** 当前选区的实际字号（px）：取选区内第一个文本节点的计算样式 */
export function currentPx() {
  const r = liveRange();
  if (!r) return null;
  const tn = firstTextInRange(r);
  let el = tn ? tn.parentElement : (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement);
  if (el && !el.isConnected) el = snap && snap.editor;
  if (!el) return null;
  try {
    const px = parseFloat(getComputedStyle(el).fontSize || "");
    return Number.isFinite(px) ? Math.round(px * 10) / 10 : null;
  } catch { return null; }
}

/* ---------------- 命令实现 ---------------- */

function wrapTag(tag) {
  const r = liveRange();
  if (!r || r.collapsed || !snap) return false;
  const ed = snap.editor;
  const off = offsets(ed, r);
  try {
    const frag = r.extractContents();
    const el = document.createElement(tag);
    el.appendChild(frag);
    r.insertNode(el);
    restoreByOffsets(ed, off.start, off.end);
    return true;
  } catch { return false; }
}

/** 更换段落标签（正文 / 标题）：只改选区所在的第一个块级行 */
export function block(tag) {
  const r = liveRange();
  if (!r || !snap || !snap.editor) return false;
  const ed = snap.editor;
  let n = r.startContainer;
  n = n.nodeType === 1 ? n : n.parentElement;
  if (!n || n === ed || !ed.contains(n)) {
    const first = [...ed.children].find((c) => c.tagName && !/^(BR|IMG|INPUT)$/i.test(c.tagName));
    if (!first) {
      try {
        const h = document.createElement(String(tag).toLowerCase().replace(/[^a-z0-9]/g, "") || "div");
        while (ed.firstChild) ed.appendChild(ed.firstChild);
        ed.appendChild(h);
        return true;
      } catch { return false; }
    }
    n = first;
  }
  let el = n;
  while (el && el !== ed && el.parentElement && el.parentElement !== ed && ed.contains(el.parentElement)) el = el.parentElement;
  if (!el || el === ed || el === document.body || el === document.documentElement || !el.tagName) return false;
  const t = String(tag).toLowerCase();
  if (t === "p" || t === "div") {
    if (/^H[1-6]$/.test(el.tagName)) {
      const d = document.createElement("div");
      d.innerHTML = el.innerHTML;
      el.replaceWith(d);
    }
  } else if (/^h[1-6]$/.test(t) && el.tagName.toLowerCase() !== t) {
    const h = document.createElement(t);
    h.innerHTML = el.innerHTML;
    el.replaceWith(h);
  }
  return true;
}

export function list(ordered) {
  const r = liveRange();
  if (!r || r.collapsed || !snap) return false;
  const ed = snap.editor;
  try {
    const frag = r.extractContents();
    const ul = document.createElement(ordered ? "ol" : "ul");
    const li = document.createElement("li");
    li.appendChild(frag);
    ul.appendChild(li);
    r.insertNode(ul);
    const nr = document.createRange();
    nr.selectNodeContents(li);
    selectRange(nr);
    const o = offsets(ed, nr);
    snap = { editor: ed, range: nr.cloneRange(), start: o.start, end: o.end };
    return true;
  } catch { return false; }
}

/** 段落对齐：按块级行设置（含 ul/ol 的 li）；顶层裸文字自动包成 div，不跨行乱套 */
function applyAlign(ed, r, value) {
  const kids = [...ed.childNodes];
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.parentNode !== ed) continue; // 已被前面包进新 div 的节点
    if (c.nodeType === 3 && !c.data.trim()) continue;
    if (c.nodeType !== 1 && c.nodeType !== 3) continue;
    let hit = false;
    try { hit = r.intersectsNode(c); } catch { hit = false; }
    if (!hit) continue;
    if (c.nodeType === 1 && isBlockTag(c)) {
      if (/^(UL|OL)$/.test(c.tagName)) [...c.children].forEach((li) => { li.style.textAlign = value; });
      else c.style.textAlign = value;
      continue;
    }
    // 顶层裸文字/内联节点：把连续的一段包成 div 后对齐
    let j = i;
    const run = [];
    while (j < kids.length) {
      const k = kids[j];
      if (k.parentNode !== ed) { j++; continue; }
      if (k.nodeType === 1 && isBlockTag(k)) break;
      if (k.nodeType === 3 && !k.data.trim()) { j++; continue; }
      run.push(k);
      j++;
    }
    if (!run.length) continue;
    const div = document.createElement("div");
    div.style.textAlign = value;
    ed.insertBefore(div, run[0]);
    run.forEach((k) => div.appendChild(k));
    i = j - 1;
  }
}

export function align(value) {
  const r = liveRange();
  if (!r || !snap || !snap.editor) return false;
  const ed = snap.editor;
  try {
    const off = offsets(ed, r);
    applyAlign(ed, r, value);
    restoreByOffsets(ed, off.start, off.end);
    return true;
  } catch { return false; }
}

export function insert(text) {
  const r = liveRange();
  if (!r || !snap) return false;
  const ed = snap.editor;
  try {
    r.deleteContents();
    const tn = document.createTextNode(text);
    r.insertNode(tn);
    const nr = document.createRange();
    nr.setStartAfter(tn); nr.collapse(true);
    selectRange(nr);
    const o = offsets(ed, nr);
    snap = { editor: ed, range: nr.cloneRange(), start: o.start, end: o.end };
    return true;
  } catch { return false; }
}

export function clearFormat() {
  const r = liveRange();
  if (!r || r.collapsed || !snap) return false;
  try {
    const ed = snap.editor;
    const orig = offsets(ed, r);
    // 选区若完整覆盖了某个带样式的祖先元素（例如整段文字被 <span style="color:red"> 包着），
    // 必须把范围扩到整个元素；否则只会清掉抽出来的副本，原祖先的样式仍留在文档里。
    const isInline = (el) =>
      !!(el && el !== ed && ed.contains(el) && /^(SPAN|FONT|B|STRONG|I|EM|U|S|STRIKE|SUB|SUP|A|H[1-6])$/i.test(el.tagName));
    const ro = offsets(ed, r);
    for (let guard = 0; guard < 24; guard++) {
      const startEl = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const endEl = r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentElement;
      let cover = null;
      for (const el of [startEl, endEl]) {
        let p = el;
        while (isInline(p)) {
          const pr = document.createRange();
          pr.selectNodeContents(p);
          const po = offsets(ed, pr);
          if (ro.start != null && ro.end != null && po.start != null && po.end != null && ro.start <= po.start && ro.end >= po.end) {
            cover = p;
            break;
          }
          p = p.parentElement;
        }
        if (cover) break;
      }
      if (!cover) break;
      r.setStartBefore(cover);
      r.setEndAfter(cover);
      const nr = offsets(ed, r);
      ro.start = nr.start; ro.end = nr.end;
    }
    const frag = r.extractContents();
    const box = document.createElement("div");
    box.appendChild(frag);
    box.querySelectorAll("[style]").forEach((e) => e.removeAttribute("style"));
    box.querySelectorAll("font,span,h1,h2,h3,h4,h5,h6").forEach((e) => {
      while (e.firstChild) e.parentNode.insertBefore(e.firstChild, e);
      e.remove();
    });
    box.querySelectorAll("b,strong,i,em,u,s,strike,sub,sup").forEach((e) => {
      while (e.firstChild) e.parentNode.insertBefore(e.firstChild, e);
      e.remove();
    });
    const out = document.createDocumentFragment();
    while (box.firstChild) out.appendChild(box.firstChild);
    // 选区只占带样式祖先的一部分时：抽出的内容还要插回有样式的祖先里，会被外层样式重新染上。
    // 给插入内容套一个回到块默认样式的壳，让「清除格式」对部分选区也生效。
    let host = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    let styled = false;
    while (host && host !== ed) {
      if (host.hasAttribute && (host.hasAttribute("style") || /^(B|STRONG|I|EM|U|S|STRIKE|SUB|SUP|FONT)$/i.test(host.tagName))) { styled = true; break; }
      host = host.parentElement;
    }
    if (styled) {
      const cs = getComputedStyle(ed);
      const wrap = document.createElement("span");
      wrap.style.fontWeight = "normal";
      wrap.style.fontStyle = "normal";
      wrap.style.textDecorationLine = "none";
      wrap.style.color = cs.color;
      wrap.style.fontSize = cs.fontSize;
      wrap.style.fontFamily = cs.fontFamily;
      wrap.style.backgroundColor = "transparent";
      wrap.appendChild(out);
      r.insertNode(wrap);
    } else {
      r.insertNode(out);
    }
    cleanupInline(ed);
    restoreByOffsets(ed, orig.start, orig.end);
    return true;
  } catch { return false; }
}

export function indent(delta) { return inline({ marginLeft: delta > 0 ? "2em" : "0" }); }
export function lineHeight(v) { return inline({ lineHeight: String(v) }); }

export function fontFamily(f) {
  const safe = String(f).replace(/["'<>;]/g, "");
  return inline({ fontFamily: `'${safe}',sans-serif` });
}
export function fontSize(px) {
  const v = typeof px === "number" ? px : parseFloat(px);
  if (!Number.isFinite(v)) return false;
  return inline({ fontSize: `${Math.max(6, Math.min(200, v))}px` });
}
export function color(c) { return inline({ color: c }); }
export function highlight(c) { return inline({ backgroundColor: c }); }
export function sup() { return wrapTag("sup"); }
export function sub() { return wrapTag("sub"); }

/* ---- Word 工具栏补齐：纯 DOM 实现（不碰 execCommand，Android WebView 安全） ---- */

const FONT_STEPS = [8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 42, 48, 56, 64, 72, 80, 96];

/** 增大/减小字号：按固定档位步进，下限 8px、上限 96px（不会无限缩小/嵌套） */
export function fontStep(delta) {
  let cur = currentPx();
  if (cur == null) {
    const ed = snap && snap.editor;
    cur = ed && ed.isConnected ? parseFloat(getComputedStyle(ed).fontSize) || 14 : 14;
  }
  let next;
  if (delta > 0) next = FONT_STEPS.find((s) => s > cur + 0.5) || FONT_STEPS[FONT_STEPS.length - 1];
  else next = [...FONT_STEPS].reverse().find((s) => s < cur - 0.5) || FONT_STEPS[0];
  return inline({ fontSize: `${next}px` });
}

/** 更改大小写：在保持 DOM 结构的前提下改选中文本的字面 */
export function changeCase(mode) {
  const r = liveRange();
  if (!r || r.collapsed || !snap) return false;
  const ed = snap.editor;
  try {
    const text = r.toString();
    let out = text;
    if (mode === "lower") out = text.toLocaleLowerCase();
    else if (mode === "upper") out = text.toLocaleUpperCase();
    else if (mode === "title") out = text.replace(/\b\w/g, (c) => c.toUpperCase());
    else if (mode === "capitalize") out = text.charAt(0).toUpperCase() + text.slice(1);
    if (out === text) return false;
    const off = offsets(ed, r);
    r.deleteContents();
    const tn = document.createTextNode(out);
    r.insertNode(tn);
    restoreByOffsets(ed, off.start, off.start + out.length);
    return true;
  } catch { return false; }
}

/** 两端对齐 / 分散对齐 */
export function justify(value) { return align(value); }

/** 多级列表：嵌套一层的项目符号（用缩进 + 圆点字符模拟，纯 DOM） */
export function multilevelList() {
  const r = liveRange();
  if (!r || r.collapsed || !snap) return false;
  const ed = snap.editor;
  try {
    const frag = r.extractContents();
    const ul = document.createElement("ul");
    ul.style.marginLeft = "2em";
    const li = document.createElement("li");
    li.style.listStyleType = "circle";
    li.appendChild(frag);
    ul.appendChild(li);
    r.insertNode(ul);
    const nr = document.createRange();
    nr.selectNodeContents(li);
    selectRange(nr);
    const o = offsets(ed, nr);
    snap = { editor: ed, range: nr.cloneRange(), start: o.start, end: o.end };
    return true;
  } catch { return false; }
}

/** 把选区内容拆成「行」：DIV/P/LI/H/BR 都当换行（Range.toString 对 <div> 行不带 \n） */
function linesOfFragment(frag) {
  const lines = [];
  let cur = "";
  const push = () => { const t = cur.trim(); if (t) lines.push(t); cur = ""; };
  const walk = (node) => {
    if (node.nodeType === 3) { cur += node.data; return; }
    if (node.nodeType !== 1) return;
    if (node.nodeName === "BR") { push(); return; }
    const block = /^(DIV|P|LI|H[1-6]|TR)$/.test(node.nodeName);
    if (block) push();
    for (const c of node.childNodes) walk(c);
    if (block) push();
  };
  for (const c of frag.childNodes) walk(c);
  push();
  return lines;
}

/** 段落排序：把选中的多行按首字符排序（按 DOM 行拆分，兼容 <div> 分行） */
export function sortLines() {
  const r = liveRange();
  if (!r || !snap) return false;
  try {
    const sortedOf = (arr) => arr.slice().sort((a, b) => a.localeCompare(b, "zh-CN"));
    const lines = r.collapsed ? [] : linesOfFragment(r.cloneContents());
    if (lines.length >= 2) {
      r.deleteContents();
      const frag = document.createDocumentFragment();
      sortedOf(lines).forEach((ln, i) => {
        if (i) frag.appendChild(document.createElement("br"));
        frag.appendChild(document.createTextNode(ln));
      });
      r.insertNode(frag);
      selectRange(r);
      return true;
    }
    // 选区/光标只落在一行里：对当前整块的多行排序（光标停在块里也能用）
    const ed = snap.editor;
    if (!ed) return false;
    const all = linesOfFragment(ed.cloneNode(true));
    if (all.length < 2) return false;
    ed.innerHTML = "";
    sortedOf(all).forEach((ln, i) => {
      if (i) ed.appendChild(document.createElement("br"));
      ed.appendChild(document.createTextNode(ln));
    });
    const nr = document.createRange();
    nr.selectNodeContents(ed); nr.collapse(false);
    selectRange(nr);
    return true;
  } catch { return false; }
}

/** 显示/隐藏段落标记：给编辑器切换一个 class，CSS 画 ¶ 占位 */
export function toggleParaMarks() {
  const ed = snap && snap.editor && snap.editor.isConnected ? snap.editor : null;
  if (!ed) return false;
  const on = !ed.classList.contains("show-para-marks");
  ed.classList.toggle("show-para-marks", on);
  return true;
}

/** 底纹（段落背景色）——与 hiliteColor 的区别是作用于整段 */
export function shading(color) { return inline({ backgroundColor: color }); }

/** 边框（给选中内容加框线） */
export function border() { return inline({ border: "1px solid var(--md-outline, #888)", padding: "2px 6px", borderRadius: "4px" }); }

let brushStyle = null;
/** 格式刷：先取样式，再套到新选区（纯 DOM，避免 execCommand） */
export function formatBrush() {
  const r = liveRange();
  if (!r || !snap) return false;
  if (brushStyle) {
    if (!inline(brushStyle)) return false;
    brushStyle = null;
    return true;
  }
  let n = firstTextInRange(r)?.parentElement;
  const picked = {};
  while (n && n !== snap.editor) {
    if (n.style) {
      for (const p of ["fontWeight", "fontStyle", "fontSize", "color", "backgroundColor", "textDecorationLine", "fontFamily"]) {
        if (n.style[p] && !picked[p]) picked[p] = n.style[p];
      }
    }
    if (!picked.fontWeight && n.matches("b,strong")) picked.fontWeight = "bold";
    if (!picked.fontStyle && n.matches("em,i")) picked.fontStyle = "italic";
    if (!picked.textDecorationLine && n.matches("u,s,strike"))
      picked.textDecorationLine = n.matches("u") ? "underline" : "line-through";
    n = n.parentElement;
  }
  if (!Object.keys(picked).length) return false;
  brushStyle = picked;
  return true;
}
export function cancelBrush() { brushStyle = null; }
export function brushArmed() { return !!brushStyle; }

/** 统一命令入口：name 对齐原 execCommand 名称，便于逐处替换 */
export function apply(name, val) {
  switch (name) {
    case "bold": return toggle("fontWeight", "bold", "normal", ["bold", "700", "600"]);
    case "italic": return toggle("fontStyle", "italic", "normal", ["italic", "oblique"]);
    case "underline": return toggle("textDecorationLine", "underline", "none", ["underline"]);
    case "strikeThrough": return toggle("textDecorationLine", "line-through", "none", ["line-through"]);
    case "foreColor": return color(val);
    case "hiliteColor": return highlight(val);
    case "fontName": return fontFamily(val);
    case "__size": return fontSize(val);
    case "__lh": return lineHeight(val);
    case "formatBlock": return block(String(val || "").replace(/[<>]/g, ""));
    case "insertText": return insert(val);
    case "insertUnorderedList": return list(false);
    case "insertOrderedList": return list(true);
    case "indent": return indent(1);
    case "outdent": return indent(-1);
    case "justifyLeft": return align("left");
    case "justifyCenter": return align("center");
    case "justifyRight": return align("right");
    case "removeFormat": return clearFormat();
    case "superscript": return sup();
    case "subscript": return sub();
    case "__sizeUp": return fontStep(1);
    case "__sizeDown": return fontStep(-1);
    case "__caseLower": return changeCase("lower");
    case "__caseUpper": return changeCase("upper");
    case "__caseTitle": return changeCase("title");
    case "__caseCapitalize": return changeCase("capitalize");
    case "justifyFull": return justify("justify");
    case "__distribute": return justify("justify");
    case "__multilevel": return multilevelList();
    case "__sort": return sortLines();
    case "__paraMarks": return toggleParaMarks();
    case "__shading": return shading(val || "#fff2cc");
    case "__border": return border();
    case "__brush": return formatBrush();
    default: return false;
  }
}

/** 没有选中文字时（光标停在段落里）：把格式套到整个文字块。
 *  OneNote 里光标停着也能改字号/颜色/字体，格式栏不会灰掉。
 *  editorOverride：点击格式条导致焦点离开编辑器时，由调用方传入最后操作的块。 */
export function applyBlock(name, val, editorOverride) {
  try {
    const a = document.activeElement;
    const ed = (editorOverride && editorOverride.isConnected ? editorOverride : null)
      || (snap && snap.editor && snap.editor.isConnected ? snap.editor : null)
      || (a && a.isContentEditable ? a.closest(".b-text[contenteditable]") : null);
    if (!ed) return false;
    const r = document.createRange();
    r.selectNodeContents(ed);
    if (!r.toString().trim() && !ed.querySelector("br")) return false; // 空块没什么可套
    snap = { editor: ed, range: r.cloneRange(), ...offsets(ed, r) };
    return apply(name, val);
  } catch { return false; }
}

/** 光标模式插入（不要求选中文字）：在光标处插入；光标不在编辑器内则插到块尾。 */
export function insertAtCaret(editor, text) {
  try {
    const ed = editor && editor.isConnected ? editor : null;
    if (!ed) return false;
    const sel = getSelection();
    let r = null;
    if (sel.rangeCount) {
      const cur = sel.getRangeAt(0);
      if (ed.contains(cur.startContainer)) r = cur.cloneRange();
    }
    if (!r) {
      r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
    }
    r.deleteContents();
    const tn = document.createTextNode(text);
    r.insertNode(tn);
    const nr = document.createRange();
    nr.setStartAfter(tn);
    nr.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nr);
    const o = offsets(ed, nr);
    snap = { editor: ed, range: nr.cloneRange(), start: o.start, end: o.end };
    return true;
  } catch { return false; }
}
