import { S, on } from "./store.js";

let bar, input, count, page, previous, selection, timer, observer;
let hits = [], index = 0;
const registry = globalThis.CSS?.highlights;
const block = "div,p,li,td,th,br,h1,h2,h3,h4,h5,h6,pre,blockquote,ul,ol";

function scan(root, pattern) {
  let nodes = [], text = "";
  function flush() {
    let i = 0;
    for (const match of text.matchAll(pattern)) {
      const end = match.index + match[0].length;
      while (nodes[i].end <= match.index) i++;
      const start = nodes[i];
      while (nodes[i].end < end) i++;
      const r = document.createRange();
      r.setStart(start.node, match.index - start.offset);
      r.setEnd(nodes[i].node, end - nodes[i].offset);
      hits.push(r);
    }
    nodes = [];
    text = "";
  }
  function visit(node) {
    if (node.nodeType === 3) {
      if (node.length) nodes.push({node, offset:text.length, end:text.length + node.length});
      text += node.data;
    } else if (node.nodeType === 1 && !node.matches("button,script,style,[hidden]")) {
      const boundary = node.matches(block);
      if (boundary) flush();
      node.childNodes.forEach(visit);
      if (boundary) flush();
    }
  }
  visit(root);
  flush();
}

function move(step) {
  if (!hits.length) return;
  index = (index + step + hits.length) % hits.length;
  const range = hits[index];
  count.textContent = (index + 1) + "/" + hits.length;
  if (registry) registry.set("find-current", new Highlight(range));
  const canvas = document.querySelector("#canvas-scroll");
  const box = canvas.getBoundingClientRect(), rect = range.getBoundingClientRect();
  const top = Math.max(box.top, bar.getBoundingClientRect().bottom);
  if (rect.top < top || rect.bottom > box.bottom || rect.left < box.left || rect.right > box.right) {
    canvas.scrollBy(rect.left - box.left - box.width / 2, rect.top - (top + box.bottom) / 2);
  }
}

function refresh() {
  registry?.delete("find-all");
  registry?.delete("find-current");
  hits = [];
  index = 0;
  if (!bar) return;
  const q = input.value;
  if (q) {
    const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    const selector = ".b-text,td,.todo-text,pre";
    for (const root of document.querySelectorAll("#blocks :is(" + selector + ")")) {
      if (!root.parentElement.closest(selector) && root.getClientRects().length) scan(root, pattern);
    }
  }
  count.textContent = q ? "0/0" : "";
  if (registry && hits.length) {
    const all = new Highlight();
    hits.forEach(r => all.add(r));
    registry.set("find-all", all);
  }
  move(0);
}

export function closeFind(restore = false) {
  if (!bar) return;
  observer.disconnect();
  clearTimeout(timer);
  bar.remove();
  bar = null;
  refresh();
  if (restore && previous?.isConnected) {
    previous.focus({ preventScroll:true });
    if (selection && previous.contains(selection.commonAncestorContainer)) {
      getSelection().removeAllRanges();
      getSelection().addRange(selection);
    }
  }
  previous = selection = input = count = observer = null;
}

export function openFind() {
  if (bar) { input.focus(); input.select(); return; }
  page = S.pageId;
  previous = document.activeElement;
  const s = getSelection();
  selection = s.rangeCount ? s.getRangeAt(0).cloneRange() : null;
  bar = document.createElement("div");
  bar.id = "page-find";
  bar.setAttribute("role","search");
  bar.innerHTML = '<input placeholder="页内查找" aria-label="页内查找"><span aria-live="polite"></span><button title="上一处 (Shift+Enter)">↑</button><button title="下一处 (Enter)">↓</button><button title="关闭 (Esc)">×</button>';
  document.body.append(bar);
  input = bar.querySelector("input");
  count = bar.querySelector("span");
  const [up,down,close] = bar.querySelectorAll("button");
  up.onclick = () => move(-1);
  down.onclick = () => move(1);
  close.onclick = () => closeFind(true);
  input.oninput = refresh;
  bar.onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") return;
    e.stopPropagation();
    if (e.isComposing) return;
    if (e.key === "Escape") closeFind(true);
    if (e.key === "Enter" && e.target === input) move(e.shiftKey ? -1 : 1);
  };
  observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 120);
  });
  observer.observe(document.querySelector("#blocks"), { subtree:true, childList:true, characterData:true });
  if (selection && previous.closest(".b-text,td,.todo-text")) input.value = selection.toString().slice(0,200);
  input.focus();
  input.select();
  refresh();
}

on("page", () => { if (bar && page !== S.pageId) closeFind(); });
