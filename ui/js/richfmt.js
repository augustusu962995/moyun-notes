/* 纯 DOM 富文本格式引擎
   ------------------------------------------------------------------
   不使用 document.execCommand：
   - Android WebView 上 execCommand("styleWithCSS") + 中文 fontName /
     formatBlock 是 native 崩溃高发点（表现为「闪退」）；
   - 部分 WebView 对 execCommand 静默失败（表现为「功能不可用」）。
   所有格式统一通过 Selection / Range + span / 语义标签实现，跨端一致。

   选区用「文本偏移快照」保存：即使编辑器 blur 后 DOM 被 decorate() 重建，
   也能按字符偏移重建 Range，不再产生指向孤儿节点的失效选区。  */

let snap = null;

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

function wrap(makeEl, keepSelection = true) {
  const r = liveRange();
  if (!r || r.collapsed) return false;
  try {
    const frag = r.extractContents();
    const el = makeEl();
    el.appendChild(frag);
    r.insertNode(el);
    if (keepSelection) {
      const nr = document.createRange();
      nr.selectNodeContents(el);
      selectRange(nr);
      snap.range = nr.cloneRange();
      const off = offsets(snap.editor, nr);
      snap.start = off.start; snap.end = off.end;
    }
    return true;
  } catch { return false; }
}

function findStyleAncestor(prop, values) {
  const r = liveRange();
  if (!r) return null;
  let n = r.startContainer;
  n = n.nodeType === 1 ? n : n.parentElement;
  while (n && snap && n !== snap.editor) {
    if (n.style && values.indexOf(n.style[prop]) >= 0) return n;
    n = n.parentElement;
  }
  return null;
}

/* ---------------- 对外命令 ---------------- */

export function toggle(prop, onVal, offVal, values) {
  const isOn = !!findStyleAncestor(prop, values && values.length ? values : [onVal]);
  return wrap(() => {
    const s = document.createElement("span");
    s.style[prop] = isOn ? offVal : onVal;
    return s;
  });
}

export function inline(styleObj) {
  return wrap(() => {
    const s = document.createElement("span");
    for (const k in styleObj) s.style[k] = styleObj[k];
    return s;
  });
}

export function block(tag) {
  const r = liveRange();
  if (!r || !snap || !snap.editor) return false;
  const ed = snap.editor;
  let n = r.startContainer;
  n = n.nodeType === 1 ? n : n.parentElement;
  // 起点就是编辑器本身（手机上点格式条导致选区塌缩时常见）：
  // 取编辑器内第一个块级子元素；没有就整块包一层，绝不能让下面的循环越过编辑器。
  if (!n || n === ed || !ed.contains(n)) {
    const first = [...ed.children].find((c) => c.tagName && !/^(BR|IMG|INPUT)$/i.test(c.tagName));
    if (!first) {
      // 空内容：建一个目标标签放进编辑器，而不是替换 html/body（那会让 WebView 崩溃闪退）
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
  // 只往上走到「编辑器的直接子元素」为止；越过编辑器就放弃，绝不碰 body/html。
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
  if (!r || r.collapsed) return false;
  try {
    const frag = r.extractContents();
    const ul = document.createElement(ordered ? "ol" : "ul");
    const li = document.createElement("li");
    li.appendChild(frag);
    ul.appendChild(li);
    r.insertNode(ul);
    return true;
  } catch { return false; }
}

export function align(value) {
  return wrap(() => {
    const s = document.createElement("span");
    s.style.display = "block";
    s.style.textAlign = value;
    return s;
  });
}

export function insert(text) {
  const r = liveRange();
  if (!r) return false;
  try {
    r.deleteContents();
    const tn = document.createTextNode(text);
    r.insertNode(tn);
    const nr = document.createRange();
    nr.setStartAfter(tn); nr.collapse(true);
    selectRange(nr);
    snap.range = nr.cloneRange();
    snap.start = snap.end = nr.toString().length;
    return true;
  } catch { return false; }
}

export function clearFormat() {
  const r = liveRange();
  if (!r || r.collapsed) return false;
  try {
    const ed = snap.editor;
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
      // 连同这个带样式的祖先元素本身一起选进来，清理时才真正移除样式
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
      wrap.style.textDecoration = "none";
      wrap.style.color = cs.color;
      wrap.style.fontSize = cs.fontSize;
      wrap.style.fontFamily = cs.fontFamily;
      wrap.style.backgroundColor = "transparent";
      wrap.appendChild(out);
      r.insertNode(wrap);
    } else {
      r.insertNode(out);
    }
    return true;
  } catch { return false; }
}

export function indent(delta) {
  return inline({ marginLeft: delta > 0 ? "2em" : "0" });
}
export function lineHeight(v) { return inline({ lineHeight: v }); }

export function fontFamily(f) {
  const safe = String(f).replace(/["'<>;]/g, "");
  return inline({ fontFamily: `'${safe}',sans-serif` });
}
export function fontSize(px) { return inline({ fontSize: `${px}px` }); }
export function color(c) { return inline({ color: c }); }
export function highlight(c) { return inline({ backgroundColor: c }); }
export function sup() { return wrap(() => document.createElement("sup")); }
export function sub() { return wrap(() => document.createElement("sub")); }

/* ---- Word 工具栏补齐：纯 DOM 实现（不碰 execCommand，Android WebView 安全） ---- */

/** 当前选区的字号（px）；粗糙但足够做 +/- 步进 */
function currentFontSize() {
  const r = liveRange();
  if (!r) return 16;
  let n = r.startContainer;
  n = n.nodeType === 1 ? n : n.parentElement;
  const anchorEl = n;
  while (n && snap && n !== snap.editor) {
    const fs = n.style && n.style.fontSize;
    if (fs) { const m = /^([\d.]+)px$/.exec(fs); if (m) return parseFloat(m[1]); }
    n = n.parentElement;
  }
  // 没有显式行内字号时读计算样式（块级字号/默认字号），否则 14px 的正文会按 16 跳档
  const host = (anchorEl && anchorEl.nodeType === 1 ? anchorEl : null) || (snap && snap.editor);
  if (host && host.isConnected) {
    try {
      const px = parseFloat(getComputedStyle(host).fontSize || "");
      if (Number.isFinite(px) && px > 0) return Math.round(px * 10) / 10;
    } catch {}
  }
  return 16;
}

/** 增大/减小字号：按常用档位步进，避免浮点漂移 */
export function fontStep(delta) {
  const cur = currentFontSize();
  const steps = [12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 64, 72];
  let next = cur;
  if (delta > 0) next = steps.find((s) => s > cur + 0.5) || cur * 1.2;
  else next = [...steps].reverse().find((s) => s < cur - 0.5) || cur / 1.2;
  return fontSize(Math.round(next));
}

/** 更改大小写：在保持 DOM 结构的前提下改选中文本的字面 */
export function changeCase(mode) {
  const r = liveRange();
  if (!r || r.collapsed) return false;
  try {
    const text = r.toString();
    let out = text;
    if (mode === "lower") out = text.toLocaleLowerCase();
    else if (mode === "upper") out = text.toLocaleUpperCase();
    else if (mode === "title") out = text.replace(/\b\w/g, (c) => c.toUpperCase());
    else if (mode === "capitalize") out = text.charAt(0).toUpperCase() + text.slice(1);
    if (out === text) return false;
    r.deleteContents();
    r.insertNode(document.createTextNode(out));
    return true;
  } catch { return false; }
}

/** 两端对齐 / 分散对齐（align 已支持 left/center/right，这里扩展） */
export function justify(value) { return align(value); }

/** 多级列表：嵌套一层的项目符号（用缩进 + 圆点字符模拟，纯 DOM） */
export function multilevelList() {
  const r = liveRange();
  if (!r || r.collapsed) return false;
  try {
    const frag = r.extractContents();
    const ul = document.createElement("ul");
    ul.style.marginLeft = "2em";
    const li = document.createElement("li");
    li.style.listStyleType = "circle";
    li.appendChild(frag);
    ul.appendChild(li);
    r.insertNode(ul);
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

/** 底纹（段落背景色）——与 hiliteColor 的区别是作用于整段 span 块 */
export function shading(color) { return inline({ backgroundColor: color }); }

/** 边框（给选中内容加框线） */
export function border() { return inline({ border: "1px solid var(--md-outline, #888)", padding: "2px 6px", borderRadius: "4px" }); }

let brushStyle = null;
/** 格式刷：先取样式，再套到新选区（纯 DOM，避免 execCommand） */
export function formatBrush() {
  const r = liveRange();
  if (!r) return false;
  if (brushStyle) {
    // 第二次点击：把保存的样式套到当前选区
    const s = brushStyle; brushStyle = null;
    return inline(s);
  }
  // 第一次点击：读取选中内容首个带样式的元素
  let n = r.startContainer;
  n = n.nodeType === 1 ? n : n.parentElement;
  const picked = {};
  while (n && snap && n !== snap.editor) {
    if (n.style) {
      for (const p of ["fontWeight", "fontStyle", "fontSize", "color", "backgroundColor", "textDecorationLine", "fontFamily"]) {
        if (n.style[p] && !picked[p]) picked[p] = n.style[p];
      }
    }
    if (Object.keys(picked).length) break;
    n = n.parentElement;
  }
  if (!Object.keys(picked).length) return false;
  brushStyle = picked;
  return true;
}
export function brushArmed() { return !!brushStyle; }

export function query(prop, values) { return !!findStyleAncestor(prop, values); }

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

/** 光标模式插入（不要求选中文字）：在光标处插入；光标不在编辑器内则插到块尾。
 *  之前日期 / 符号按钮只在有选区时可用，光标停在块里点了没反应。 */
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
    snap = { editor: ed, range: nr.cloneRange(), ...offsets(ed, nr) };
    return true;
  } catch { return false; }
}
