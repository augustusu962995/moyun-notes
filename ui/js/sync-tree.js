// 目录与正文分开比较。基线只记录目录属性、顺序和页面位置，不复制页面内容。
const bookKey = id => "b:" + id;
const sectionKey = id => "s:" + id;
const pageKey = id => "p:" + id;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function readTree(db, pages) {
  const nodes = {}, order = {}, rows = {}, originals = new Map();
  function visit(list, parent) {
    for (const obj of list || []) {
      const book = parent === "root";
      const key = book ? bookKey(obj?.id) : sectionKey(obj?.id);
      if (!obj || typeof obj.id !== "string" || !obj.id || originals.has(key)) {
        throw Error("笔记本或分区编号异常，已暂停合并");
      }
      originals.set(key, obj);
      nodes[key] = {parent, name:obj.name ?? "", color:obj.color ?? ""};
      (order[parent] ||= []).push(key);
      if (!book && obj.pages?.length) rows[key] = [...obj.pages];
      visit(book ? obj.sections : obj.children, key);
    }
  }
  visit(db.notebooks, "root");
  const places = {};
  for (const [id, p] of pages) {
    places[id] = [p.notebookId ?? null, p.sectionId ?? null, p.parentId ?? null];
    if (p.children?.length) rows[pageKey(id)] = [...p.children];
  }
  const trash = (db.trashed || []).filter(e => e.kind === "notebook").map(e => e.notebook.id).sort();
  return {snapshot:{nodes, order, rows, places, trash}, originals};
}

// 仅比较三方共有的兄弟节点。另一端新增的条目按下一个仍存在的邻居插入。
function ordered(allowed, local = [], remote = [], prior = []) {
  const select = list => [...new Set(list.filter(id => allowed.has(id)))];
  const a = select(local), b = select(remote);
  const left = new Set(a), right = new Set(b);
  const shared = prior.filter(id => left.has(id) && right.has(id));
  const common = new Set(shared);
  const x = a.filter(id => common.has(id)), y = b.filter(id => common.has(id));
  const moved = !same(x, shared);
  if (moved && !same(y, shared) && !same(x, y)) {
    throw Error("两台设备对同一组条目的排序不同，请先调整为相同顺序再同步");
  }
  const main = moved ? a : b, other = moved ? b : a;
  const known = new Set(main), before = new Map();
  let pending = [];
  for (const id of other) {
    if (!known.has(id)) pending.push(id);
    else if (pending.length) { before.set(id, pending); pending = []; }
  }
  const result = new Set();
  for (const id of main) {
    for (const added of before.get(id) || []) result.add(added);
    result.add(id);
  }
  for (const id of pending) result.add(id);
  for (const id of allowed) result.add(id);
  return [...result];
}

function choose(a, b, old, label) {
  if (a === b || a === old) return b;
  if (b === old) return a;
  throw Error("两台设备修改了" + label + "，请先统一后再同步");
}

export function requireCompatibleLegacyTree(a,b) {
  const explain = () => { throw Error("旧版缺少目录基线，两端目录有差异，请先核对名称、位置和顺序再同步"); };
  for (const [id, node] of Object.entries(a.nodes)) {
    if (b.nodes[id] && !same(node, b.nodes[id])) explain();
  }
  for (const field of ["order","rows"]) {
    for (const [id, x] of Object.entries(a[field])) {
      const y = b[field][id] || [];
      const left = new Set(x), right = new Set(y);
      if (!same(x.filter(k => right.has(k)), y.filter(k => left.has(k)))) explain();
    }
  }
}

export function rebuildTree(db, left, right, prior) {
  const a = left.snapshot, b = right.snapshot;
  // 基线中已在回收站的空笔记本也能被显式恢复。
  const wasDeleted = new Set(prior?.trash);
  db.trashed = db.trashed.filter(e => {
    if (e.kind !== "notebook" || !wasDeleted.has(e.notebook.id)) return true;
    const key = bookKey(e.notebook.id);
    return !a.nodes[key] && !b.nodes[key];
  });
  const deleted = new Set(db.trashed.filter(e => e.kind === "notebook").map(e => bookKey(e.notebook.id)));
  const nodes = new Map(), parents = new Map(), children = new Map();
  const add = (map, key, id) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(id);
  };
  for (const key of new Set([...Object.keys(b.nodes), ...Object.keys(a.nodes)])) {
    if (deleted.has(key)) continue;
    const x = a.nodes[key], y = b.nodes[key], old = prior?.nodes?.[key];
    const l = left.originals.get(key), r = right.originals.get(key);
    if (old && (!x || !y)) {
      if (!same(x || y, old)) throw Error("一端删除了目录，另一端修改了它，请先核对目录再同步");
      continue;
    }
    const node = {...(r || l)};
    let parent = (y || x).parent;
    if (x && y && old) {
      const title = String(old.name || node.id).slice(0,50);
      const field = (k, label) => choose(x[k], y[k], old[k], "「" + title + "」的" + label);
      parent = field("parent", "位置");
      for (const [k,label] of [["name","名称"],["color","颜色"]]) {
        const value = field(k,label);
        if (value || k in node || k in l) node[k] = value;
      }
    }
    if (l && "collapsed" in l) node.collapsed = l.collapsed;
    if (key.startsWith("b:")) node.sections = [];
    else { node.children = []; node.pages = []; }
    nodes.set(key, node);
    parents.set(key, parent);
    add(children, parent, key);
  }
  const sections = new Map(), reachable = new Set();
  function branches(parent, book) {
    const keys = ordered(children.get(parent) || new Set(), a.order[parent], b.order[parent], prior?.order?.[parent]);
    return keys.map(key => {
      reachable.add(key);
      const node = nodes.get(key);
      if (parent === "root") node.sections = branches(key, node);
      else {
        sections.set(node.id, {node,book});
        node.children = branches(key,book);
      }
      return node;
    });
  }
  db.notebooks = branches("root", null);
  for (const key of nodes.keys()) {
    if (reachable.has(key)) continue;
    // 旧客户端可能仍保留回收站笔记本的原分区。不要同时重建已删除的目录。
    const seen = new Set();
    let id = key;
    while (parents.has(id)) {
      if (seen.has(id)) throw Error("合并后分区层级循环，请核对两台设备的分区位置");
      seen.add(id);
      id = parents.get(id);
    }
    if (!deleted.has(id)) throw Error("分区的上级目录已被删除，请核对两台设备的目录");
  }

  function fallback() {
    if (!sections.has("sec_sync_recovered")) {
      let book = db.notebooks.find(n => n.id === "nb_sync_recovered");
      if (!book) {
        book = { id:"nb_sync_recovered", name:"同步恢复", sections:[] };
        db.notebooks.push(book);
      }
      const node = { id:"sec_sync_recovered", name:"待核对", pages:[], children:[] };
      book.sections.push(node);
      sections.set(node.id, {node,book});
    }
    return sections.get("sec_sync_recovered");
  }
  const pages = db.pages, rows = new Map();
  for (const p of Object.values(pages)) {
    const {node,book} = sections.get(p.sectionId) || fallback();
    p.sectionId = node.id;
    p.notebookId = book.id;
  }
  for (const p of Object.values(pages)) {
    if (!p.parentId || !Object.hasOwn(pages, p.parentId) || pages[p.parentId].sectionId !== p.sectionId) {
      p.parentId = null;
    }
    add(rows, p.parentId ? pageKey(p.parentId) : sectionKey(p.sectionId), p.id);
  }
  const checked = new Set();
  for (const p of Object.values(pages)) {
    const path = new Set();
    for (let id = p.id; id && !checked.has(id); id = pages[id].parentId) {
      if (path.has(id)) throw Error("合并后页面层级循环，已保留原文件");
      path.add(id);
    }
    for (const id of path) checked.add(id);
  }
  const list = key => ordered(rows.get(key) || new Set(), a.rows[key], b.rows[key], prior?.rows?.[key]);
  for (const {node} of sections.values()) node.pages = list(sectionKey(node.id));
  for (const p of Object.values(pages)) p.children = list(pageKey(p.id));
}
