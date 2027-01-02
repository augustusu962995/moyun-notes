// 三方比较用上次实际传输的页面指纹，不使用设备时钟、字数或块数。
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const record = x => !!x && typeof x === "object" && !Array.isArray(x);
const clone = x => JSON.parse(JSON.stringify(x));
const DELETED = "trash", PURGED = "purged";
const gone = value => value === DELETED || value === PURGED;

function canonical(x) {
  if (Array.isArray(x)) return x.map(canonical);
  if (!record(x)) return x;
  return Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])]));
}

async function fingerprint(page) {
  // 仅切换当前页面也会改 updated。子页列表由子页自己的 parentId 决定。
  const { updated, deletedAt, _v, children, ...body } = page;
  body.parentId ??= null;
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(body)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

function pageMap(db) {
  if (!Array.isArray(db?.notebooks) || !(record(db.pages) || Array.isArray(db.pages))) {
    throw Error("笔记结构不完整，已停止同步");
  }
  const pages = new Map();
  for (const [key, page] of Object.entries(db.pages)) {
    const id = Array.isArray(db.pages) ? page?.id : key;
    if (!record(page) || typeof id !== "string" || !id || pages.has(id)
        || (page.id != null && page.id !== id) || own(Object.prototype, id)) {
      throw Error("页面编号异常，已停止同步");
    }
    pages.set(id, { ...page, id });
  }
  return pages;
}

function removedPages(entry) {
  return entry?.kind === "notebook" ? Object.values(entry.pages || {}) : [entry?.page];
}

// 清空回收站只留下编号和指纹，不保存已清除的正文。
export async function rememberPurge(db, entry) {
  const digests = new Map(Object.entries(db.purgedPages || {}));
  for (const p of removedPages(entry)) {
    if (p?.id && !own(db.pages, p.id)) digests.set(p.id, await fingerprint(p));
  }
  if (!db.trashed.includes(entry)) throw Error("回收站已变化，请重新打开");
  db.purgedPages = Object.fromEntries(digests);
}

async function index(db) {
  const pages = pageMap(db);
  const trash = new Map(), states = new Map();
  for (const entry of db.trashed || []) {
    for (const page of removedPages(entry)) {
      if (!page?.id || trash.has(page.id)) continue;
      trash.set(page.id, page);
      states.set(page.id, DELETED);
    }
  }
  for (const id of Object.keys(db.purgedPages || {})) states.set(id, PURGED);
  await Promise.all([...pages].map(async ([id, p]) => states.set(id, await fingerprint(p))));
  return { pages, trash, states, purged: db.purgedPages || {} };
}

export async function pageBase(db, hash) {
  const { states } = await index(db);
  return { hash, pages: Object.fromEntries(states) };
}

// 合并回收站，防止同一页面同时出现在正文和回收站。整本恢复仍沿用原数据结构。
function mergeTrash(local, remote, states) {
  const seen = new Set(), books = new Set(), entries = [];
  for (const item of [...(remote.trashed || []), ...(local.trashed || [])]) {
    if (item.kind === "notebook") {
      const id = item.notebook?.id;
      const pages = removedPages(item).filter(p => states.get(p?.id) === DELETED && !seen.has(p.id));
      if (books.has(id) || (!pages.length && Object.keys(item.pages || {}).length)) continue;
      books.add(id);
      entries.push({ ...item, pages: Object.fromEntries(pages.map(p => [p.id, p])) });
      for (const p of pages) seen.add(p.id);
    } else if (item.page && states.get(item.page.id) === DELETED && !seen.has(item.page.id)) {
      entries.push(item);
      seen.add(item.page.id);
    }
  }
  return entries;
}

function rebuildTree(db, local) {
  const pages = db.pages, sections = new Map(), books = new Map();
  const deletedBooks = new Set(db.trashed.filter(e => e.kind === "notebook").map(e => e.notebook.id));
  db.notebooks = db.notebooks.filter(nb => !deletedBooks.has(nb.id));
  function addSections(list, nb) {
    for (const s of list || []) {
      if (sections.has(s.id)) throw Error("分区编号重复，已暂停合并");
      sections.set(s.id, { s, nb });
      addSections(s.children, nb);
    }
  }
  for (const nb of db.notebooks) {
    books.set(nb.id, nb);
    addSections(nb.sections, nb);
  }
  // 只补回仍有页面的本机分支，保留嵌套分区。
  const needed = new Set(Object.values(pages).map(p => p.sectionId));
  function supplement(list, dest, nb) {
    for (const s of list || []) {
      const existing = sections.get(s.id);
      const target = existing?.s || { ...s, children: [] };
      supplement(s.children, target.children ||= [], nb);
      if (!existing && (needed.has(s.id) || target.children.length)) {
        dest.push(target);
        sections.set(s.id, { s: target, nb });
      }
    }
  }
  for (const source of local.notebooks) {
    if (deletedBooks.has(source.id)) continue;
    const nb = books.get(source.id) || { ...source, sections: [] };
    supplement(source.sections, nb.sections ||= [], nb);
    if (!books.has(nb.id) && nb.sections.length) {
      db.notebooks.push(nb);
      books.set(nb.id, nb);
    }
  }
  // 原分区被删除时，冲突副本必须仍能在侧栏找到。
  function fallback() {
    if (!sections.has("sec_sync_recovered")) {
      let nb = books.get("nb_sync_recovered");
      if (!nb) {
        nb = { id: "nb_sync_recovered", name: "同步恢复", sections: [] };
        db.notebooks.push(nb);
        books.set(nb.id, nb);
      }
      const s = { id: "sec_sync_recovered", name: "待核对", pages: [], children: [] };
      nb.sections.push(s);
      sections.set(s.id, { s, nb });
    }
    return sections.get("sec_sync_recovered");
  }
  for (const p of Object.values(pages)) {
    const { s, nb } = sections.get(p.sectionId) || fallback();
    p.sectionId = s.id;
    p.notebookId = nb.id;
    if (!own(pages, p.parentId) || pages[p.parentId].sectionId !== s.id) p.parentId = null;
  }
  const lists = new Map();
  for (const { s } of sections.values()) {
    lists.set(s, new Set((s.pages || []).filter(k => own(pages, k) && !pages[k].parentId && pages[k].sectionId === s.id)));
  }
  for (const p of Object.values(pages)) {
    const ancestors = new Set([p.id]);
    for (let id = p.parentId; id; id = pages[id]?.parentId) {
      if (ancestors.has(id)) throw Error("合并后页面层级循环，已保留原文件");
      ancestors.add(id);
    }
    lists.set(p, new Set((p.children || []).filter(id => own(pages, id) && pages[id].parentId === p.id)));
  }
  for (const p of Object.values(pages)) {
    const parent = p.parentId ? pages[p.parentId] : sections.get(p.sectionId).s;
    lists.get(parent).add(p.id);
  }
  for (const { s } of sections.values()) s.pages = [...lists.get(s)];
  for (const p of Object.values(pages)) p.children = [...lists.get(p)];
}

export async function mergeWorkspace(localInput, remoteInput, hash) {
  const local = clone(localInput), remote = clone(remoteInput);
  const [a, b] = await Promise.all([index(local), index(remote)]);
  const cfg = local.prefs?.sync || {};
  const base = cfg.baseHash && cfg.pageBase?.hash === cfg.baseHash ? cfg.pageBase.pages || {} : {};
  const ids = [...new Set([...a.states.keys(), ...b.states.keys()])].sort();
  const states = new Map(), pages = new Map(), copies = [];
  for (const id of ids) {
    const x = a.states.get(id), y = b.states.get(id);
    const prior = own(base, id) ? base[id] : undefined;
    let winner = b;
    if (!y) winner = a;
    else if (!x || x === y) winner = b;
    else if (x === prior) winner = b;
    else if (y === prior) winner = a;
    else if (gone(x) && gone(y)) winner = x === PURGED ? a : b;
    else if (gone(x) || gone(y)) {
      winner = gone(x) ? a : b;
      const live = winner === a ? b : a;
      const removed = winner.trash.get(id);
      // 无共同版本时，用回收站中删除前的内容识别另一台设备的旧副本。
      const previous = removed ? await fingerprint(removed) : winner.purged[id];
      if (previous !== live.states.get(id)) copies.push([id, live]);
    } else {
      // 双方都改动，或首次配对无共同版本。保留完整页面，不混拼块。
      copies.push([id, a]);
    }
    states.set(id, winner.states.get(id));
    if (winner.pages.has(id)) pages.set(id, winner.pages.get(id));
  }
  const conflicts = [];
  for (const [id, side] of copies) {
    const source = side.pages.get(id);
    const copyId = "pg_conflict_" + side.states.get(id);
    if (states.has(copyId)) continue;
    pages.set(copyId, { ...source, id: copyId, parentId: null, children: [],
      title: (source.title || "无标题页面") + "（同步冲突副本）" });
    conflicts.push(copyId);
  }
  const db = { ...remote, pages: Object.fromEntries(pages), prefs: local.prefs || {},
    trashed: mergeTrash(local, remote, states) };
  const purged = ids.filter(id => states.get(id) === PURGED);
  if (purged.length) db.purgedPages = Object.fromEntries(purged.map(id => [id, b.purged[id] || a.purged[id]]));
  else delete db.purgedPages;
  rebuildTree(db, local);
  db.prefs.sync ||= {};
  db.prefs.sync.pageBase = { hash, pages: Object.fromEntries(b.states) };
  db.prefs.sync.baseHash = hash;
  const needsPush = conflicts.length > 0 || ids.some(id => states.get(id) !== b.states.get(id));
  return { db, conflicts, needsPush };
}
