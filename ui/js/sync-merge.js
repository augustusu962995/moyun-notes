import { readTree, rebuildTree, requireCompatibleLegacyTree } from "./sync-tree.js";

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
  return { pages, trash, states, purged: db.purgedPages || {}, tree: readTree(db, pages) };
}

export async function pageBase(db, hash) {
  const { states, tree } = await index(db);
  return { hash, pages: Object.fromEntries(states), tree: tree.snapshot };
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

// 把发生移动的页面临时放回上次的位置，再比较正文。位置和正文分别变更时能一起保留。
async function mergeMovedPage(x, y, place, prior) {
  const [notebookId, sectionId, parentId] = place;
  if (x.notebookId === y.notebookId && x.sectionId === y.sectionId &&
      (x.parentId ?? null) === (y.parentId ?? null)) return null;
  const reset = page => ({ ...page, notebookId, sectionId, parentId });
  const moved = p => p.sectionId !== sectionId || (p.parentId ?? null) !== parentId;
  if (moved(x) && moved(y) &&
      (x.sectionId !== y.sectionId || (x.parentId ?? null) !== (y.parentId ?? null))) return null;
  const [a,b] = await Promise.all([fingerprint(reset(x)), fingerprint(reset(y))]);
  if (a !== b && a !== prior && b !== prior) return null;
  const location = moved(x) ? x : y;
  return { ...(a === prior ? y : x), sectionId:location.sectionId, parentId:location.parentId ?? null };
}

export async function mergeWorkspace(localInput, remoteInput, hash) {
  const local = clone(localInput), remote = clone(remoteInput);
  const [a, b] = await Promise.all([index(local), index(remote)]);
  const cfg = local.prefs?.sync || {};
  const previous = cfg.baseHash && cfg.pageBase?.hash === cfg.baseHash ? cfg.pageBase : null;
  const base = previous?.pages || {};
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
      const place = previous?.tree?.places?.[id];
      if (Array.isArray(place) && prior && !gone(prior)) {
        const merged = await mergeMovedPage(a.pages.get(id), b.pages.get(id), place, prior);
        if (merged) {
          pages.set(id, merged);
          states.set(id, await fingerprint(merged));
          continue;
        }
      }
      // 双方都改动，或首次配对无共同版本。保留完整页面，不混拼块。
      copies.push([id, a]);
    }
    states.set(id, winner.states.get(id));
    if (winner.pages.has(id)) pages.set(id, winner.pages.get(id));
  }
  const conflicts = [];
  for (const [id, side] of copies) {
    const source = side.pages.get(id);
    const stem = "pg_conflict_" + side.states.get(id);
    const copy = { ...source, id: stem, parentId: null, children: [],
      title: (source.title || "无标题页面") + "（同步冲突副本）" };
    // 编号只能证明曾经创建过副本，不能证明用户没有继续编辑它。
    // 逐个核对已占用的位置，沿用相同副本；旧副本已改时另存，不覆盖任一稿。
    let copyId = stem, suffix = 1;
    while (pages.has(copyId)) {
      if (states.get(copyId) === await fingerprint({ ...copy, id: copyId })) break;
      copyId = stem + "_" + (++suffix);
    }
    // 已删除的冲突副本保留删除记录，避免过期设备重试时将其复活。
    if (states.has(copyId)) continue;
    pages.set(copyId, { ...copy, id: copyId });
    conflicts.push(copyId);
  }
  const db = { ...remote, pages: Object.fromEntries(pages), prefs: local.prefs || {},
    trashed: mergeTrash(local, remote, states) };
  const purged = ids.filter(id => states.get(id) === PURGED);
  if (purged.length) db.purgedPages = Object.fromEntries(purged.map(id => [id, b.purged[id] || a.purged[id]]));
  else delete db.purgedPages;
  if (previous && !previous.tree && cfg.pendingUpload && previous.hash !== hash) {
    // 旧基线没有目录记录，两边都变过时无法判断同一条目的名称或顺序应以哪边为准。
    requireCompatibleLegacyTree(a.tree.snapshot, b.tree.snapshot);
  }
  rebuildTree(db, a.tree, b.tree, previous?.tree);
  db.prefs.sync ||= {};
  db.prefs.sync.pageBase = { hash, pages: Object.fromEntries(b.states), tree: b.tree.snapshot };
  db.prefs.sync.baseHash = hash;
  const needsPush = conflicts.length > 0 || ids.some(id => states.get(id) !== b.states.get(id))
    || JSON.stringify(canonical(readTree(db, pages).snapshot)) !== JSON.stringify(canonical(b.tree.snapshot));
  return { db, conflicts, needsPush };
}
