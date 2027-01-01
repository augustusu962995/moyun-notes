import { clear } from "./richfmt.js";

const selector = ".b-text[contenteditable]";
const editor = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest(selector);

// Only a live selection in ONE editor may authorize a list operation.
export function listTarget() {
  const s = getSelection();
  if (!s?.rangeCount) return null;
  const r = s.getRangeAt(0);
  const ed = editor(r.startContainer);
  const focused = editor(document.activeElement);
  if (!ed || ed !== editor(r.endContainer) || (focused && focused !== ed)) return null;
  return { ed, range: r.cloneRange() };
}

export const styles = {
  ul: [["disc","•","实心圆"],["circle","○","空心圆"],["square","▪","方块"],
       ['"◆  "',"◆","菱形"],['"✓  "',"✓","对勾"],['"➤  "',"➤","箭头"],
       ['"—  "',"—","短横线"],['"★  "',"★","星形"],['"□  "',"□","空心方框"]],
  ol: [["decimal","1.","数字"],["decimal-leading-zero","01.","两位数"],["lower-alpha","a.","小写字母"],
       ["upper-alpha","A.","大写字母"],["lower-roman","i.","小写罗马"],["upper-roman","I.","大写罗马"],
       ["cjk-ideographic","一、","中文"],["lower-greek","α.","希腊字母"],["cjk-decimal","一.","中文数字"]]
};

function lines(ed) {
  const rows = [];
  let run = [];
  function flush() {
    if (run.length) rows.push({ nodes: run });
    run = [];
  }
  for (const node of ed.childNodes) {
    if (node.matches?.("ul,ol")) {
      flush();
      for (const li of node.children) rows.push({ nodes: [li], list: node });
    } else if (node.matches?.("div,p,h1,h2,h3,h4,h5,h6,pre,blockquote,table,figure,hr")) {
      flush();
      rows.push({ nodes: [node], block: true });
    } else {
      run.push(node);
      if (node.nodeName === "BR") flush();
    }
  }
  flush();
  return rows;
}

function selectedRows(target) {
  if (!target) return false;
  const { ed, range } = target;
  if (!ed.isConnected || !ed.contains(range.commonAncestorContainer)) return false;
  const common = range.commonAncestorContainer;
  const list = (common.nodeType === 1 ? common : common.parentElement)?.closest("ol,ul");
  const rows = list && ed.contains(list) && list.parentElement !== ed
    ? [...list.children].filter(n => n.matches("li")).map(li => ({ nodes: [li], list }))
    : lines(ed);
  const hit = rows.filter(row => row.nodes.some(n => {
    if (!range.intersectsNode(n)) return false;
    if (range.collapsed || !n.contains(range.endContainer) || range.endOffset !== 0) return true;
    // Selecting up to the start of the next paragraph excludes that paragraph.
    let edge = range.endContainer;
    while (edge !== n && !edge.previousSibling) edge = edge.parentNode;
    return edge !== n;
  }));
  if (!hit.length && range.collapsed && range.startContainer === ed && rows.length) {
    const at = ed.childNodes[range.startOffset] || ed.lastChild;
    const row = rows.find(x => x.list === at || x.nodes.includes(at));
    if (row) hit.push(row);
  }
  if (!hit.length && rows.length) return false;
  return { ed, range, rows, hit };
}

// Native HTML counters can start at any integer, run backwards and
// contain individual li[value] overrides. Only count direct list items.
function ordinals(owner) {
  const items = [...owner.children].filter(el => el.localName === "li");
  let n = owner.hasAttribute("start") ? owner.start : owner.reversed ? items.length : 1;
  return items.map(li => {
    if (li.hasAttribute("value")) n = li.value;
    const pair = [li, n];
    n += owner.reversed ? -1 : 1;
    return pair;
  });
}

export function numberingContext(target) {
  const selected = selectedRows(target);
  const owner = selected?.hit?.[0]?.list;
  if (owner?.localName !== "ol" || selected.hit.some(row => row.list !== owner)) return null;
  const item = selected.hit[0].nodes[0];
  if (item.localName !== "li" || item.querySelector("ol,ul")) return null;
  const inside = !!item.previousElementSibling;
  let previous = owner.previousElementSibling;
  while (previous && !previous.matches("ol")) previous = previous.previousElementSibling;
  const end = !inside && previous ? ordinals(previous).at(-1) : null;
  const continuation = end ? end[1] + (previous.reversed ? -1 : 1) : null;
  const canContinue = inside ? item.hasAttribute("value") :
    continuation !== null && continuation >= -2147483648 && continuation <= 2147483647;
  return { owner, item, inside, continuation, canContinue };
}

export function renumber(target, restart, undo) {
  const ctx = numberingContext(target);
  if (!ctx || (!restart && !ctx.canContinue)) return false;
  const { owner, item, inside, continuation } = ctx;
  undo();
  if (inside) {
    if (restart) item.value = 1;
    else item.removeAttribute("value");
  } else {
    owner.start = restart ? 1 : continuation;
    item.removeAttribute("value");
  }
  finish(target.ed, target.range);
  return true;
}

export function changeList(target, kind, style, undo) {
  const selected = selectedRows(target);
  if (!selected) return false;
  const { ed, range, rows, hit } = selected;
  const remove = style === "none" || (!style && hit.length && hit.every(x => x.list?.localName === kind));
  if (remove && !hit.some(x => x.list)) return false;
  if (remove && hit.every(row => row.list === hit[0].list) && hit[0].list?.parentElement.matches("li")) {
    return moveLevel(selected, true, undo);
  }
  // With only a caret, changing the marker updates the list as a unit.
  if (!remove && range.collapsed && hit.length === 1 && hit[0].list) {
    const owner = hit[0].list;
    hit.splice(0, 1, ...rows.filter(row => row.list === owner));
  }
  undo();
  // Keep a single counter for partial marker changes, including imported
  // start, reversed and li[value] attributes. Do not move the selection.
  if (style && !remove && hit.every(row => row.list?.localName === kind)) {
    const groups = new Map();
    for (const row of hit) {
      if (!groups.has(row.list)) groups.set(row.list, []);
      groups.get(row.list).push(row.nodes[0]);
    }
    for (const [owner, items] of groups) {
      const whole = items.length === owner.children.length;
      if (whole) owner.style.listStyleType = style;
      for (const li of items) li.style.listStyleType = whole ? "" : style;
    }
    finish(ed, range);
    return true;
  }
  // When a list is split around a converted item, retain the original
  // ordinal on the first untouched item of each resulting fragment.
  const starts = new Map();
  for (const owner of new Set(hit.map(row => row.list))) {
    if (owner?.localName !== "ol") continue;
    for (const [li, n] of ordinals(owner)) starts.set(li, n);
  }
  const collapsed = range.collapsed;
  clear();
  // Move the original text nodes, then restore the caret without splitting them.
  const caret = range.collapsed && range.startContainer.nodeType === 3 ? range.startContainer : null;
  const offset = range.startOffset;
  if (!rows.length) {
    ed.append(document.createElement("br"));
    hit.push({ nodes: [ed.firstChild] });
  }
  let dest, last;
  const changed = [];
  for (const row of hit) {
    let first = row.nodes[0];
    if (row.list) {
      const src = first.parentElement;
      if (first.previousElementSibling) {
        const before = src.cloneNode(false);
        if (src.reversed && !src.hasAttribute("start")) before.start = starts.get(src.firstElementChild);
        src.before(before);
        while (src.firstChild !== first) before.append(src.firstChild);
      }
      src.before(first);
      if (!src.children.length) src.remove();
      else if (starts.has(src.firstElementChild)) src.start = starts.get(src.firstElementChild);
    }
    if (remove) {
      if (!row.list) continue;
      const div = document.createElement("div");
      div.style.cssText = first.style.cssText;
      div.style.removeProperty("list-style-type");
      div.style.removeProperty("list-style-position");
      div.append(...first.childNodes);
      first.replaceWith(div);
      changed.push(div);
      continue;
    }
    if (!dest || dest.nextSibling !== first) {
      dest = document.createElement(kind);
      if (style) dest.style.listStyleType = style;
      first.before(dest);
    }
    last = document.createElement("li");
    dest.append(last);
    if (row.list) {
      last.style.cssText = first.style.cssText;
      last.style.removeProperty("list-style-type");
      last.append(...first.childNodes);
      first.remove();
    } else if (row.block && first.matches("div,p") && !first.attributes.length) {
      last.append(...first.childNodes);
      first.remove();
    } else {
      const end = row.nodes.at(-1);
      last.append(...row.nodes);
      if (end.nodeName === "BR" && last.childNodes.length > 1) end.remove();
    }
    if (!last.childNodes.length) last.append(document.createElement("br"));
    changed.push(last);
  }
  ed.focus({ preventScroll: true });
  const next = document.createRange();
  if (caret && ed.contains(caret)) {
    next.setStart(caret, offset);
    next.collapse(true);
  } else {
    next.selectNodeContents(changed[0]);
    if (collapsed) next.collapse(true);
    else next.setEndAfter(changed.at(-1).lastChild || changed.at(-1));
  }
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(next);
  ed.dispatchEvent(new Event("input", { bubbles: true }));
  window.__fmtUndoArmed = Date.now();
  return true;
}

function finish(ed, range) {
  clear();
  ed.focus({ preventScroll: true });
  getSelection().removeAllRanges();
  getSelection().addRange(range);
  ed.dispatchEvent(new Event("input", { bubbles: true }));
  window.__fmtUndoArmed = Date.now();
}

export function alignRows(value, undo) {
  const selected = selectedRows(listTarget());
  if (!selected?.hit.length) return false;
  const { ed, range, hit } = selected;
  const { startContainer: a, endContainer: b, startOffset: x, endOffset: y } = range;
  undo();
  for (const row of hit) {
    let el = row.nodes[0];
    if (!row.list && !row.block) {
      el = document.createElement("div");
      row.nodes[0].before(el);
      el.append(...row.nodes);
    }
    el.style.textAlign = value;
    if (row.list) {
      el.style.listStylePosition = ["center","right"].includes(value) ? "inside" : "";
      for (const p of el.querySelectorAll(":scope > div, :scope > p")) p.style.textAlign = value;
    }
  }
  if (a !== ed && b !== ed) {
    range.setStart(a, x);
    range.setEnd(b, y);
  }
  finish(ed, range);
  return true;
}

// Spaces and manual line breaks are editable content. Only a lone placeholder
// break in an otherwise empty item may be discarded with its marker.
function blank(node, placeholder = false) {
  if (node.querySelector("img,video,audio,table,svg,hr,ul,ol,iframe,object,input,[contenteditable=false]")) return false;
  return !node.textContent.replace(/[\u200b\ufeff]/g, "") &&
    node.querySelectorAll("br").length <= (placeholder ? 1 : 0);
}

// Move entire items, preserving their descendants and the text selection.
function moveLevel({ ed, range, hit }, out, undo) {
  const list = hit[0].list;
  if (!list || hit.some(row => row.list !== list)) return false;
  const items = hit.map(row => row.nodes[0]);
  const first = items[0], last = items.at(-1);
  const parent = list.parentElement;
  const prev = first.previousElementSibling;
  if (out ? !parent.matches("li") || !parent.parentElement.matches("ul,ol") : !prev?.matches("li")) return false;
  const { startContainer:a, endContainer:b, startOffset:x, endOffset:y, collapsed } = range;
  undo();
  if (out) {
    // Later siblings follow the promoted item. Keep document order intact.
    if (last.nextElementSibling) {
      const tail = list.cloneNode(false);
      tail.removeAttribute("id");
      tail.removeAttribute("start");
      while (last.nextSibling) tail.append(last.nextSibling);
      last.append(tail);
    }
    parent.after(...items);
    if (!list.children.length) list.remove();
  } else {
    let nested = prev.lastElementChild;
    if (prev.lastChild !== nested || nested?.localName !== list.localName) {
      nested = document.createElement(list.localName);
      prev.append(nested);
    }
    nested.append(...items);
  }
  if (items.some(li => li.contains(a)) && items.some(li => li.contains(b))) {
    range.setStart(a,x);
    range.setEnd(b,y);
  } else {
    range.selectNodeContents(first);
    if (collapsed) range.collapse(true);
    else range.setEndAfter(last);
  }
  finish(ed, range);
  return true;
}

export function listKey(e, key, undo) {
  if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || (e.shiftKey && key !== "Tab")) return;
  const target = listTarget();
  if (!target || target.ed !== e.target || !e.cancelable) return;
  const selected = selectedRows(target);
  if (!selected?.hit.length || !selected.hit.every(row => row.list)) return;
  const { ed, range, hit } = selected;
  const items = hit.map(row => row.nodes[0]);
  const first = items[0], last = items.at(-1);
  if (range.collapsed && !first.contains(range.startContainer)) return;
  if (key === "Tab" && moveLevel(selected, e.shiftKey, undo)) {
    e.preventDefault();
    return;
  }
  if (items.some(li => li.querySelector("ul,ol"))) return;
  const margins = items.map(el => parseFloat(el.style.marginInlineStart) || 0);
  const indent = delta => {
    e.preventDefault();
    undo();
    items.forEach((el,i) => {
      const n = Math.min(16, Math.max(0, margins[i] + delta * 2));
      el.style.marginInlineStart = n ? n + "em" : "";
    });
    finish(ed, range);
  };
  if (key === "Tab") {
    if (!e.shiftKey || margins.some(Boolean)) indent(e.shiftKey ? -1 : 1);
    return;
  }
  const edgeEmpty = (li, start) => {
    const r = document.createRange();
    r.selectNodeContents(li);
    const node = start ? range.startContainer : range.endContainer;
    if (!li.contains(node)) return !range.collapsed;
    if (start) r.setEnd(node, range.startOffset);
    else r.setStart(node, range.endOffset);
    return blank(r.cloneContents(), !start && blank(li, true));
  };
  const emptyItem = blank(first, true);
  if (!range.collapsed) {
    if (key === "Enter" || first.parentNode !== last.parentNode ||
        !edgeEmpty(first,true) || !edgeEmpty(last,false)) return;
  } else if (!emptyItem && (key !== "Backspace" || !edgeEmpty(first,true))) return;
  e.preventDefault();
  if (range.collapsed) {
    if (key !== "Delete" && moveLevel(selected, true, undo)) return;
    if (margins[0]) return indent(-1);
    if (!emptyItem || key === "Enter") return changeList(target, first.parentNode.localName, "none", undo);
  }
  undo();
  const owner = first.parentNode;
  const next = last.nextElementSibling, prev = first.previousElementSibling;
  items.forEach(li => li.remove());
  let dest = next || prev;
  if (!dest) {
    dest = document.createElement("div");
    dest.append(document.createElement("br"));
    owner.replaceWith(dest);
  }
  range.selectNodeContents(dest);
  range.collapse(!prev || !!next);
  finish(ed, range);
}
