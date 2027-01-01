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
       ['"◆  "',"◆","菱形"],['"✓  "',"✓","对勾"],['"➤  "',"➤","箭头"]],
  ol: [["decimal","1.","数字"],["decimal-leading-zero","01.","两位数"],["lower-alpha","a.","小写字母"],
       ["upper-alpha","A.","大写字母"],["lower-roman","i.","小写罗马"],["upper-roman","I.","大写罗马"],
       ["cjk-ideographic","一、","中文"]]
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

export function changeList(target, kind, style, undo) {
  if (!target) return false;
  const { ed, range } = target;
  if (!ed.isConnected || !ed.contains(range.commonAncestorContainer)) return false;
  const rows = lines(ed);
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
  const remove = style === "none" || (!style && hit.length && hit.every(x => x.list?.localName === kind));
  if (remove && !hit.some(x => x.list)) return false;
  // With only a caret, changing the marker updates the list as a unit.
  if (!remove && range.collapsed && hit.length === 1 && hit[0].list) {
    const owner = hit[0].list;
    hit.splice(0, 1, ...rows.filter(row => row.list === owner));
  }
  undo();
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
        src.before(before);
        while (src.firstChild !== first) before.append(src.firstChild);
      }
      src.before(first);
      if (!src.children.length) src.remove();
    }
    if (remove) {
      if (!row.list) continue;
      const div = document.createElement("div");
      div.style.cssText = first.style.cssText;
      div.style.removeProperty("list-style-type");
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
    if (range.collapsed) next.collapse(true);
    else next.setEndAfter(changed.at(-1).lastChild || changed.at(-1));
  }
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(next);
  ed.dispatchEvent(new Event("input", { bubbles: true }));
  window.__fmtUndoArmed = Date.now();
  return true;
}
