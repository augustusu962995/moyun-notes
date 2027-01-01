/* 应用状态与持久化：db 全量在内存，改动 600ms 防抖后落盘（Rust 侧原子写入 + 自动备份） */

import * as api from "./api.js";
import { uid, debounce, fmtTime } from "./util.js";
import { applyCustomTheme } from "./theme.js";
import { sanitizeHtml } from "./richfmt.js";

export const S = {
  db: null,
  pageId: null,
  notebookId: null,
  sectionId: null,
  selBlock: null,
  selBlocks: [],
  editingBlock: null,
  zoom: 1,
  panelOpen: false,
  ws: null,
  dirty: false,
  saving: false,
  lastSaved: 0,
  undo: [],
  redo: [],
  searchFilter: "all",
  listeners: {},
};

export function on(evt, fn) {
  (S.listeners[evt] ||= []).push(fn);
}
export function emit(evt, payload) {
  (S.listeners[evt] || []).forEach((fn) => fn(payload));
}

/* ---------------- 初始化 ---------------- */

export async function init() {
  S.ws = await api.wsInfo();
  let raw = await api.loadDb();
  let db = null;
  try {
    db = JSON.parse(raw);
  } catch {
    db = null;
  }
  if (!db || !db.notebooks || !db.notebooks.length) db = seedDb();
  S.db = migrate(db);
  applyTheme(S.db.prefs.theme || "light");
  // 毛玻璃：默认开；检测到无硬件 GPU（软件渲染 / 远程桌面 / 虚拟机）时默认关闭，
  // 否则每次操作都要重算 backdrop-filter 模糊，点击按钮与拖动都会明显卡顿。
  // 用户仍可在「设置 → 外观」手动重新打开（显式设为 true/false 后以用户选择为准）。
  if (S.db.prefs.glass === undefined && detectSoftwareGL()) S.db.prefs.glass = false;
  document.documentElement.dataset.glass = S.db.prefs.glass === false ? "off" : "on";
  // 启动落位：优先用「设置 → 启动页与默认位置」里指定的启动页 / 启动分区；没指定才回到上次停留的页面
  const first = resolveBootPage(S.db.prefs);
  if (first) selectPage(first);
  // 注意：这里不再 await saveNow()。
  // 启动时先等 4MB+ 数据写入 + 备份复制再渲染，会让窗口黑屏/空白明显更久；
  // 首次落盘改由 main.js 在首屏绘制并显示窗口之后异步补做（种子/迁移结果照样会保存）。
}

/** 检测并修复重复 id（notebook / section / page）。
 *  症状：点 A 分区的折叠箭头，B 分区跟着收起——因为两者 id 相同。 */
function fixDuplicateIds(db) {
  const seen = new Set();
  let fixed = 0;
  const uniq = (id, prefix) => {
    let v = id;
    while (!v || seen.has(v)) {
      v = `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
      fixed++;
    }
    seen.add(v);
    return v;
  };
  db.notebooks ||= [];
  for (const nb of db.notebooks) {
    const before = nb.id;
    nb.id = uniq(nb.id, "nb");
    if (before != null && nb.id !== before) {
      for (const p of Object.values(db.pages || {})) {
        if (p.notebookId === before) p.notebookId = nb.id;
      }
    }
    const walkSec = (secs) => {
      for (const sec of secs || []) {
        const oldId = sec.id;
        const newId = uniq(sec.id, "sec");
        if (newId !== oldId) {
          sec.id = newId;
          // 页面引用的 sectionId 需要跟着换
          for (const pid of sec.pages || []) {
            const p = db.pages?.[pid];
            if (p && p.sectionId === oldId) p.sectionId = newId;
          }
          // 递归子分区的页面
          const relink = (list) => {
            for (const s2 of list || []) {
              for (const pid of s2.pages || []) {
                const p = db.pages?.[pid];
                if (p && p.sectionId === oldId) p.sectionId = newId;
              }
              relink(s2.children);
            }
          };
          relink(sec.children);
        }
        walkSec(sec.children);
      }
    };
    walkSec(nb.sections);
  }
  // 页面 id 去重
  const pages = db.pages || {};
  const pageSeen = new Set();
  for (const [pid, page] of Object.entries(pages)) {
    if (pageSeen.has(pid)) continue;
    pageSeen.add(pid);
  }
  if (fixed > 0) {
    db.prefs ||= {};
    db.prefs.idFixCount = (db.prefs.idFixCount || 0) + fixed;
  }
  return fixed;
}

/** 同一页面里出现 id 相同的多个块（历史拉取合并按 html 去重、把同名块追加成多份）。
 *  症状：同一段内容在画布上显示两三个重叠的副本；按 id 删除时会把它们一起删光。
 *  自愈：每个 id 只保留内容最完整的一份。 */
function fixDuplicateBlocks(db) {
  let fixed = 0;
  const score = (b) => {
    let n = String(b?.html ?? b?.text ?? b?.code ?? "").length;
    for (const it of b?.items || []) n += String(it?.name ?? it?.text ?? "").length;
    return n;
  };
  for (const p of Object.values(db.pages || {})) {
    const blocks = p?.blocks;
    if (!Array.isArray(blocks) || blocks.length < 2) continue;
    const idx = new Map();
    const out = [];
    for (const b of blocks) {
      const id = b && b.id;
      if (!id) { out.push(b); continue; }
      if (idx.has(id)) {
        const i = idx.get(id);
        if (score(b) > score(out[i])) out[i] = b;
        fixed++;
      } else {
        idx.set(id, out.length);
        out.push(b);
      }
    }
    if (out.length !== blocks.length) p.blocks = out;
  }
  return fixed;
}

function migrate(db) {
  db.version = db.version || 1;
  // id 唯一性自愈：历史上出现过重复 id（导入/克隆所致），会让折叠等按 id 寻址的功能串台
  fixDuplicateIds(db);
  // 块 id 去重：拉取合并的历史 bug 会把同一个块（同 id）追加多份
  const blkFix = fixDuplicateBlocks(db);
  if (blkFix > 0) {
    db.prefs ||= {};
    db.prefs.blockDupFix = (db.prefs.blockDupFix || 0) + blkFix;
  }
  db.trashed ||= [];
  db.prefs ||= { theme: "light", lastPage: null };
  // 新页面的默认文字格式（只影响之后新建的块，已有块保持原样）
  // 默认：14px、宋体（SimSun）。老版本种子的空字体 + 14.5px 一次性升级为新默认，用户改过的默认保留。
  const oldSeedDefaults = (d) => !d || ((!d.fontFamily || d.fontFamily === "") && Math.abs((Number(d.fontSize) || 14.5) - 14.5) < 0.01);
  if (!db.prefs.defaultsV2) {
    if (oldSeedDefaults(db.prefs.defaults)) {
      db.prefs.defaults = {
        ...(db.prefs.defaults || {}),
        fontFamily: "SimSun",
        fontSize: 14,
        lineHeight: (db.prefs.defaults && db.prefs.defaults.lineHeight) || 1.6,
        bold: !!(db.prefs.defaults && db.prefs.defaults.bold),
      };
    }
    db.prefs.defaultsV2 = true;
  }
  db.prefs.defaults ||= { fontFamily: "SimSun", fontSize: 14, lineHeight: 1.6, bold: false };
  // 老版本新建文字块时会把旧默认 14.5px 写进每个块：一次性迁到新默认 14px 宋体（显式改过字体/字号的块保留）
  if (!db.prefs.textDefaultV2) {
    for (const p of Object.values(db.pages || {})) {
      for (const b of p?.blocks || []) {
        if (!b || (b.type !== "text" && b.type !== "combo")) continue;
        if (!b.fontFamily && Math.abs(Number(b.size || 0) - 14.5) < 0.01) {
          b.size = 14;
          b.fontFamily = "SimSun";
        }
      }
    }
    db.prefs.textDefaultV2 = true;
  }
  // v1.3.58 一次性清洗旧格式引擎留下的超深嵌套 span / span 包 div（非法嵌套会把块挤成窄条、字号越点越不生效）
  if (!db.prefs.richCleanV1) {
    for (const p of Object.values(db.pages || {})) {
      for (const b of p?.blocks || []) {
        if (!b || (b.type !== "text" && b.type !== "combo") || typeof b.html !== "string") continue;
        if (!/<span|<font/i.test(b.html)) continue;
        const fixed = sanitizeHtml(b.html);
        if (fixed !== b.html) b.html = fixed;
      }
    }
    db.prefs.richCleanV1 = true;
  }
  for (const nb of db.notebooks) {
    nb.sections ||= [];
    nb.color ||= "#1f7a6f";
    const fix = (sec) => {
      sec.pages ||= [];
      sec.children ||= [];
      for (const pid of sec.pages) {
        const p = db.pages[pid];
        if (p) {
          p.blocks ||= [];
          p.tags ||= [];
          p.notebookId = nb.id;
          p.sectionId = sec.id;
        }
      }
      sec.children.forEach(fix);
    };
    nb.sections.forEach(fix);
  }
  // 一次性修复：文件类块改成 OneNote 式卡片（早先是 680×460 的大框，占满画布）
  if (!db.prefs.fileCardFix) {
    for (const p of Object.values(db.pages || {})) {
      for (const b of p.blocks || []) {
        if (b.type === "doc" || b.type === "file") {
          if (!b.w || b.w > 220) b.w = 150;
          if (!b.h || b.h > 200) b.h = 128;
        }
      }
    }
    db.prefs.fileCardFix = true;
  }

  // 一次性修复：早期版本按窗口宽度压窄过内容块，这里恢复各类型的默认宽度
  if (!db.prefs.layoutFix) {
    const DEF = { text: 700, todo: 560, table: 700, code: 560, chart: 520, doc: 700, ink: 620, image: 440, file: 460 };
    for (const p of Object.values(db.pages)) {
      for (const b of p.blocks || []) {
        if (b.w && b.w < 420 && DEF[b.type]) b.w = DEF[b.type];
      }
    }
    db.prefs.layoutFix = true;
  }

  // 页面层级（子页面/下级笔记本）：补齐 children / parentId，sec.pages 只保留顶层。
  // 顶层顺序必须沿用原 sec.pages 的顺序，不能按对象遍历顺序重排。
  for (const nb of db.notebooks) {
    for (const sec of allSectionsOf(nb)) {
      const allIds = Object.values(db.pages).filter((p) => p.sectionId === sec.id).map((p) => p.id);
      const set = new Set(allIds);
      for (const id of allIds) {
        const p = db.pages[id];
        p.children = (p.children || []).filter((cid) => set.has(cid) && cid !== id);
        if (p.parentId && !set.has(p.parentId)) p.parentId = null;
      }
      const tops = [];
      for (const id of sec.pages) {
        const p = db.pages[id];
        if (p && set.has(id) && (!p.parentId || !set.has(p.parentId))) tops.push(id);
      }
      for (const id of allIds) if (!tops.includes(id) && !db.pages[id].parentId) tops.push(id);
      sec.pages = tops;
      const seen = new Set();
      const walk = (id) => {
        if (seen.has(id)) return;
        seen.add(id);
        for (const cid of db.pages[id].children || []) {
          if (!set.has(cid)) continue;
          db.pages[cid].parentId = id;
          walk(cid);
        }
      };
      tops.forEach(walk);
    }
  }
  return db;
}

/* ---------------- 数据访问 ---------------- */

export const getPage = (id) => S.db.pages[id];
export const currentPage = () => getPage(S.pageId);
export const allNotebooks = () => S.db.notebooks;
export const getNotebook = (id) => S.db.notebooks.find((n) => n.id === id);

export function notebookOfSection(secId) {
  for (const nb of S.db.notebooks) {
    let hit = false;
    walkSections(nb.sections, (x) => {
      if (x.id === secId) hit = true;
    });
    if (hit) return nb;
  }
  return null;
}
function walkSections(list, cb) {
  for (const s of list || []) {
    cb(s);
    if (s.children?.length) walkSections(s.children, cb);
  }
}

export function getSection(id) {
  for (const nb of S.db.notebooks) {
    let found = null;
    walkSections(nb.sections, (x) => {
      if (x.id === id) found = x;
    });
    if (found) return found;
  }
  return null;
}

export function sectionPath(secId) {
  const path = [];
  for (const nb of S.db.notebooks) {
    const dfs = (list, trail) => {
      for (const s of list || []) {
        if (s.id === secId) {
          path.push(...trail, s);
          return true;
        }
        if (s.children?.length && dfs(s.children, [...trail, s])) return true;
      }
      return false;
    };
    if (dfs(nb.sections, [])) return path;
  }
  return path;
}
export const currentSection = () => getSection(S.sectionId);
export const currentNotebook = () => getNotebook(S.notebookId);

export function sectionPages(secId) {
  const sec = getSection(secId);
  return (sec?.pages || []).map((id) => S.db.pages[id]).filter(Boolean);
}

export function allPages() {
  const out = [];
  for (const nb of S.db.notebooks) {
    for (const sec of nb.sections) {
      for (const pid of sec.pages) {
        const p = S.db.pages[pid];
        if (p) out.push({ ...p, _nb: nb, _sec: sec });
      }
    }
  }
  return out;
}

export function findPageByTitle(title) {
  const t = title.trim().toLowerCase();
  return allPages().find((p) => (p.title || "").trim().toLowerCase() === t);
}

/** 解析「启动时打开」设置：返回要打开的 pageId；没指定或目标已删除返回 null（回退到上次停留页面） */
export function resolveLaunchPage(prefs = S.db?.prefs || {}) {
  const t = prefs.launchTarget || {};
  if (t.mode === "page" && t.pageId && getPage(t.pageId)) return t.pageId;
  if (t.mode === "section") {
    const sec = t.sectionId ? getSection(t.sectionId) : null;
    const pid = (sec?.pages || []).find((id) => getPage(id));
    if (pid) return pid;
  }
  return null;
}

/** 启动时打开哪一页：显式启动页 → 上次停留的页面 → 第一个笔记本的第一个页面 */
export function resolveBootPage(prefs = S.db?.prefs || {}) {
  const t = resolveLaunchPage(prefs);
  if (t) return t;
  if (prefs.lastPage && getPage(prefs.lastPage)) return prefs.lastPage;
  return S.db.notebooks[0]?.sections[0]?.pages[0] || null;
}

/* ---------------- 选择 ---------------- */

export function selectPage(pageId, opts = {}) {
  const p = getPage(pageId);
  if (!p) return;
  S.pageId = pageId;
  S.sectionId = p.sectionId;
  S.notebookId = p.notebookId;
  S.selBlock = null;
  S.selBlocks = [];
  S.db.prefs.lastPage = pageId;
  S.undo = [];
  S.redo = [];
  editGroup = { key: "", at: 0 };
  emit("page", { pageId, opts });
  markDirty();
}

export function selectSection(secId) {
  const sec = getSection(secId);
  if (!sec) return;
  S.sectionId = secId;
  const nb = notebookOfSection(secId);
  if (!nb) return;
  S.notebookId = nb.id;
  nb.collapsed = false;
  S.sectionId = secId;
  const firstPage = sec.pages[0];
  if (firstPage && getPage(firstPage)) {
    selectPage(firstPage);
  } else {
    // 空分区：明确清掉当前页，界面要显示"这里还没有页面"，而不是留着上一页
    S.pageId = null;
    emit("section", { secId });
    emit("page");
  }
  emit("structure");
}

/* ---------------- 增删 ---------------- */

const now = () => Date.now();

/** 把笔记本移动到目标索引（拖拽排序用） */
export function moveNotebook(nbId, toIndex) {
  const list = S.db.notebooks;
  const from = list.findIndex((n) => n.id === nbId);
  if (from < 0) return;
  const [nb] = list.splice(from, 1);
  list.splice(Math.max(0, Math.min(toIndex, list.length)), 0, nb);
  markDirty();
  emit("structure");
}

/** 把分区拖到指定位置：before/after 作为目标兄弟，child 变成目标的子级 */
export function moveSectionTo(secId, targetSecId, mode = "child") {
  if (secId === targetSecId) return false;
  const nbFrom = notebookOfSection(secId);
  if (!nbFrom) return false;
  const find = (list, id) => {
    const i = list.findIndex((x) => x.id === id);
    if (i >= 0) return { list, i, sec: list[i] };
    for (const s of list) {
      if (s.children?.length) { const r = find(s.children, id); if (r) return r; }
    }
    return null;
  };
  const from = find(nbFrom.sections, secId);
  if (!from) return false;

  // 目标可以在**别的笔记本**里（跨本拖动）
  const nbTo = targetSecId ? notebookOfSection(targetSecId) : nbFrom;
  const to = targetSecId ? (nbTo ? find(nbTo.sections, targetSecId) : null) : null;
  if (targetSecId && !to) return false;
  // 同本内不能把父级拖进自己的后代
  if (to && nbTo === nbFrom && mode === "child" && find(from.sec.children || [], targetSecId)) return false;
  // 同本内不能拖到自己前面/后面造成无效移动
  if (to && nbTo === nbFrom && mode !== "child" && to.sec === from.sec) return false;

  const [moved] = from.list.splice(from.i, 1);
  const dest = targetSecId ? nbTo : nbFrom;

  // 跨本时，分区下所有页面改挂到目标笔记本
  if (dest !== nbFrom) {
    const relink = (sec) => {
      for (const pid of sec.pages || []) {
        const pg = S.db.pages?.[pid];
        if (pg) pg.notebookId = dest.id;
      }
      (sec.children || []).forEach(relink);
    };
    relink(moved);
  }

  if (!to) {
    dest.sections.push(moved);
  } else if (mode === "child") {
    (to.sec.children ||= []).push(moved);
    to.sec.collapsed = false;
  } else {
    const idx = to.list.indexOf(to.sec);
    to.list.splice(mode === "before" ? idx : idx + 1, 0, moved);
  }
  markDirty();
  emit("structure");
  return true;
}

/** 分区在兄弟间移动（含跨父级） */
export function moveSection(secId, delta) {
  const nb = notebookOfSection(secId);
  if (!nb) return;
  const findList = (list) => {
    const i = list.findIndex((x) => x.id === secId);
    if (i >= 0) return { list, i };
    for (const s of list) {
      if (s.children?.length) {
        const r = findList(s.children);
        if (r) return r;
      }
    }
    return null;
  };
  const hit = findList(nb.sections);
  if (!hit) return;
  const j = hit.i + delta;
  if (j < 0 || j >= hit.list.length) return;
  const [x] = hit.list.splice(hit.i, 1);
  hit.list.splice(j, 0, x);
  markDirty();
  emit("structure");
}

/** 删除笔记本：整本进回收站（含所有页面），可整体恢复 */
export function trashNotebook(nbId) {
  const nb = S.db.notebooks.find((n) => n.id === nbId);
  if (!nb) return null;
  const pages = {};
  for (const sec of allSectionsOf(nb)) {
    for (const pid of sec.pages) {
      const p = S.db.pages[pid];
      if (p) { pages[pid] = p; delete S.db.pages[pid]; }
    }
  }
  const entry = { kind: "notebook", notebook: JSON.parse(JSON.stringify(nb)), pages, at: now() };
  S.db.trashed.unshift(entry);
  S.db.notebooks = S.db.notebooks.filter((n) => n.id !== nbId);
  markDirty();
  emit("structure");
  return entry;
}

/** 恢复整本笔记本 */
export function restoreNotebook(index) {
  const entry = S.db.trashed[index];
  if (!entry || entry.kind !== "notebook") return null;
  const nb = entry.notebook;
  for (const [pid, p] of Object.entries(entry.pages || {})) S.db.pages[pid] = p;
  S.db.notebooks.push(nb);
  S.db.trashed.splice(index, 1);
  markDirty();
  emit("structure");
  return nb;
}

export function createNotebook(name = "新笔记本", color = "#1f7a6f") {
  const nb = { id: uid("nb"), name, color, collapsed: false, sections: [] };
  S.db.notebooks.push(nb);
  const sec = { id: uid("sec"), name: "新分区", pages: [] };
  nb.sections.push(sec);
  markDirty();
  emit("structure");
  return nb;
}

export function createSection(targetId, name = "新分区") {
  const sec = { id: uid("sec"), name, pages: [], children: [] };
  const parentSection = getSection(targetId);
  if (parentSection) {
    (parentSection.children ||= []).push(sec);
    markDirty();
    emit("structure");
    return sec;
  }
  const nb = getNotebook(targetId);
  if (!nb) return null;
  nb.sections.push(sec);
  markDirty();
  emit("structure");
  return sec;
}

export function allSectionsOf(nb) {
  const out = [];
  walkSections(nb.sections, (x) => out.push(x));
  return out;
}

export function collectSectionPages(sec) {
  const out = [...(sec.pages || [])];
  for (const child of sec.children || []) out.push(...collectSectionPages(child));
  return out;
}

export function removeSectionDeep(secId) {
  const prune = (list) =>
    list.filter((x) => {
      if (x.id === secId) return false;
      if (x.children?.length) x.children = prune(x.children);
      return true;
    });
  for (const nb of S.db.notebooks) nb.sections = prune(nb.sections);
}

export function createPage(sectionId, data = {}) {
  const sec = getSection(sectionId);
  if (!sec) return null;
  const page = {
    id: uid("pg"),
    title: data.title || "无标题页面",
    tags: data.tags || [],
    created: now(),
    updated: now(),
    blocks: data.blocks || [],
    children: [],
    parentId: data.parentId || null,
    _v: 0,
  };
  S.db.pages[page.id] = page;
  const nb = notebookOfSection(sectionId);
  page.notebookId = nb ? nb.id : S.notebookId;
  page.sectionId = sectionId;
  const parent = page.parentId ? getPage(page.parentId) : null;
  if (parent) {
    parent.children ||= [];
    parent.children.push(page.id);
    if (data.top) {
      parent.children.pop();
      parent.children.unshift(page.id);
    }
  } else if (data.top) sec.pages.unshift(page.id);
  else sec.pages.push(page.id);
  markDirty();
  emit("structure");
  selectPage(page.id);
  return page;
}

/* ---------------- 速记箱（碎片归位） ---------------- */

/** 找到「收件箱 / inbox」分区：优先同名分区，其次「收件箱」笔记本下的第一个分区，最后退回第一个分区 */
export function findInboxSection() {
  const ds = [];
  for (const nb of S.db?.notebooks || []) {
    const walk = (list) => {
      for (const sec of list || []) {
        ds.push({ sec, nb });
        if (sec.children?.length) walk(sec.children);
      }
    };
    walk(nb.sections);
  }
  if (!ds.length) return null;
  const byName = ds.find(({ sec }) => /^(inbox|收件箱)$/i.test(String(sec.name || "").trim()));
  if (byName) return byName.sec;
  const byNb = ds.find(({ nb }) => /收件箱/.test(String(nb.name || "")));
  return (byNb || ds[0]).sec;
}

/** 速记箱页面：全局唯一（prefs.quickInboxPageId），不存在时在该分区自动创建，不改当前所在页面 */
export function quickInboxPage() {
  S.db.prefs ||= {};
  const keep = S.db.prefs.quickInboxPageId;
  if (keep && S.db.pages[keep]) return S.db.pages[keep];
  const sec = findInboxSection();
  if (!sec) return null;
  const existed = (sec.pages || []).map((id) => S.db.pages[id]).find((p) => p && p.title === "速记箱");
  if (existed) { S.db.prefs.quickInboxPageId = existed.id; return existed; }
  const nb = notebookOfSection(sec.id);
  const page = {
    id: uid("pg"),
    title: "速记箱",
    tags: [],
    created: now(),
    updated: now(),
    blocks: [],
    children: [],
    parentId: null,
    _v: 0,
    notebookId: nb ? nb.id : S.notebookId,
    sectionId: sec.id,
  };
  S.db.pages[page.id] = page;
  sec.pages ||= [];
  sec.pages.unshift(page.id);
  S.db.prefs.quickInboxPageId = page.id;
  markDirty();
  emit("structure");
  return page;
}

/** 页面所在的兄弟列表（顶层页面在 sec.pages，子页面在 parent.children） */
export function pageSiblings(pageId) {
  const p = getPage(pageId);
  if (!p) return [];
  if (p.parentId) {
    const parent = getPage(p.parentId);
    return parent?.children || [];
  }
  return getSection(p.sectionId)?.pages || [];
}

/** 拖动页面：before/after 做兄弟，child 变成目标的下级页面 */
export function movePageTo(pageId, targetId, mode = "child") {
  const page = getPage(pageId);
  const target = getPage(targetId);
  if (!page || !target || pageId === targetId) return false;
  const inSubtree = (id, rootId) => {
    if (id === rootId) return true;
    const p = getPage(id);
    return !!(p && (p.children || []).some((c) => inSubtree(c, rootId)));
  };
  if (mode === "child" && inSubtree(targetId, pageId)) return false;
  const from = pageSiblings(pageId);
  const fi = from.indexOf(pageId);
  if (fi >= 0) from.splice(fi, 1);
  if (mode === "child") {
    target.children ||= [];
    target.children.push(pageId);
    page.parentId = target.id;
  } else {
    const list = pageSiblings(targetId);
    const ti = list.indexOf(targetId);
    list.splice(mode === "before" ? ti : ti + 1, 0, pageId);
    page.parentId = target.parentId || null;
  }
  const syncSec = (id) => {
    const p = getPage(id);
    if (!p) return;
    p.sectionId = target.sectionId;
    (p.children || []).forEach(syncSec);
  };
  syncSec(pageId);
  markDirty();
  emit("structure");
  return true;
}

export function deletePage(pageId, { toTrash = true } = {}) {
  const page = getPage(pageId);
  if (!page) return;
  const sec = getSection(page.sectionId);
  // 连同所有下级页面一起进最近删除
  const collect = (id, out = []) => {
    const p = S.db.pages[id];
    if (!p) return out;
    out.push(p);
    for (const cid of p.children || []) collect(cid, out);
    return out;
  };
  const all = collect(pageId);
  if (sec) sec.pages = sec.pages.filter((id) => id !== pageId);
  if (page.parentId) {
    const parent = getPage(page.parentId);
    if (parent) parent.children = (parent.children || []).filter((id) => id !== pageId);
  }
  for (const p of all) {
    if (toTrash) {
      p.deletedAt = now();
      S.db.trashed.unshift({ page: p, at: now() });
    }
    delete S.db.pages[p.id];
  }
  let next = null;
  if (sec) next = sec.pages[0] || null;
  if (!next) {
    const nb = notebookOfSection(page.sectionId);
    const other = nb ? allSectionsOf(nb).find((s) => s.pages.length) : null;
    next = other?.pages[0] || null;
  }
  markDirty();
  emit("structure");
  if (next) selectPage(next);
  else {
    const p = createPage(sectionId0() || ensureAnySection(), { title: "无标题页面" });
    if (p) selectPage(p.id);
  }
}

function sectionId0() {
  return getSection(S.sectionId) ? S.sectionId : null;
}
function ensureAnySection() {
  for (const nb of S.db.notebooks) if (nb.sections.length) return nb.sections[0].id;
  const nb = createNotebook("我的笔记本");
  return nb.sections[0].id;
}

export function restorePage(trashIdx) {
  const entry = S.db.trashed[trashIdx];
  if (!entry) return;
  S.db.trashed.splice(trashIdx, 1);
  const page = entry.page;
  delete page.deletedAt;
  S.db.pages[page.id] = page;
  const sec = getSection(page.sectionId) || ensureSectionFor(page);
  sec.pages.push(page.id);
  markDirty();
  emit("structure");
  selectPage(page.id);
}

function ensureSectionFor(page) {
  const nb = getNotebook(page.notebookId) || S.db.notebooks[0];
  let sec = nb.sections.find((s) => s.id === page.sectionId);
  if (!sec) {
    sec = { id: page.sectionId || uid("sec"), name: "已恢复", pages: [] };
    nb.sections.push(sec);
  }
  return sec;
}

export function duplicatePage(pageId) {
  const p = getPage(pageId);
  if (!p) return;
  const copy = JSON.parse(JSON.stringify(p));
  copy.id = uid("pg");
  copy.title = `${p.title} 副本`;
  copy.created = copy.updated = now();
  S.db.pages[copy.id] = copy;
  const sec = getSection(p.sectionId);
  if (sec) {
    const i = sec.pages.indexOf(pageId);
    sec.pages.splice(i + 1, 0, copy.id);
  }
  markDirty();
  emit("structure");
  selectPage(copy.id);
}

/* ---------------- 保存 ---------------- */

let editRevision = 0;
let pendingSave;
export function markDirty() {
  editRevision++;
  S.dirty = true;
  emit("dirty", true);
  scheduleSave();
}

export const scheduleSave = debounce(() => {
  if (S.dirty) saveNow().catch(() => {}); // save-error already surfaced
}, 600);

// Never acknowledge edits that were made while an earlier snapshot was writing.
export function saveNow() {
  if (!S.db) return Promise.resolve();
  if (pendingSave) return pendingSave;
  pendingSave = Promise.resolve().then(async () => {
    S.saving = true;
    emit("saving", true);
    do {
      const revision = editRevision;
      const db = S.db;
      const page = currentPage();
      if (page) page.updated = now();
      db.updatedAt = now();
      await api.saveDb(JSON.stringify(db));
      if (db !== S.db) return;
      if (revision !== editRevision) continue;
      S.dirty = false;
      S.lastSaved = Date.now();
      emit("saved", S.lastSaved);
      if (page) maybeVersion(page);
    } while (S.dirty);
  }).catch(e => {
    S.dirty = true;
    emit("save-error", String(e));
    throw e;
  }).finally(() => {
    pendingSave = null;
    S.saving = false;
  });
  return pendingSave;
}

const versionAt = {};
function maybeVersion(page) {
  const last = versionAt[page.id] || 0;
  if (Date.now() - last < 120000) return;
  versionAt[page.id] = Date.now();
  api.saveVersion(page.id, JSON.stringify(page)).catch(() => {});
}

export function touchPage(page = currentPage()) {
  if (!page) return;
  page.updated = now();
  markDirty();
}

/* ---------------- 撤销 / 重做 ---------------- */

/* 输入类改动的分组记录：同一输入点（key 相同）短间隔内连续敲字只压一帧快照，
   Ctrl+Z 一次撤回这一段连续输入；停顿超过 gap 毫秒或换了位置才会新开一帧。 */
let editGroup = { key: "", at: 0 };

export function pushUndo(page = currentPage(), label = "") {
  if (!page) return;
  editGroup = { key: "", at: 0 }; // 显式快照（拖拽/删除/格式…）结束当前输入分组
  const snap = JSON.stringify({ title: page.title, blocks: page.blocks, tags: page.tags });
  const top = S.undo[S.undo.length - 1];
  if (top && top.pageId === page.id && top.snap === snap) return;
  S.undo.push({ pageId: page.id, snap, label });
  if (S.undo.length > 60) S.undo.shift();
  S.redo.length = 0;
  emit("undo-state");
}

/** 输入（打字 / 删字 / 待办文字 / 表格单元格…）变更前调用：按编辑点分组压入撤销帧 */
export function pushUndoGrouped(key, gap = 800) {
  const now = Date.now();
  if (key !== editGroup.key || now - editGroup.at > gap) {
    pushUndo();
    editGroup = { key, at: now };
  } else {
    editGroup.at = now;
  }
}

function applyUndoSnap(item) {
  const page = getPage(item.pageId);
  if (!page) return null;
  const snap = JSON.parse(item.snap);
  page.title = snap.title;
  page.blocks = snap.blocks;
  page.tags = snap.tags || [];
  page.updated = now();
  S.selBlock = null;
  S.selBlocks = [];
  S.editingBlock = null;
  editGroup = { key: "", at: 0 };
  markDirty();
  // 注意 keepZoom 要放在 opts 里（页面事件处理读 d.opts.keepZoom）：撤销/重做后保持当前画布缩放与滚动位置
  emit("page", { pageId: page.id, opts: { keepZoom: true } });
  emit("undo-state");
  return page;
}

export function undo() {
  const item = S.undo.pop();
  if (!item) return false;
  const page = getPage(item.pageId);
  if (!page) return false;
  S.redo.push({ ...item, snap: JSON.stringify({ title: page.title, blocks: page.blocks, tags: page.tags }) });
  return !!applyUndoSnap(item);
}

export function redo() {
  const item = S.redo.pop();
  if (!item) return false;
  const page = getPage(item.pageId);
  if (!page) return false;
  S.undo.push({ ...item, snap: JSON.stringify({ title: page.title, blocks: page.blocks, tags: page.tags }) });
  return !!applyUndoSnap(item);
}

/* ---------------- 主题（浅色 / 深色 / 自动跟随系统） ---------------- */

const mql = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

/** 把三档设置解析成实际生效的 light / dark */
function resolveTheme(mode) {
  if (mode === "auto") return mql && mql.matches ? "dark" : "light";
  return mode === "dark" ? "dark" : "light";
}

export function applyTheme(mode) {
  if (!mode || !["light", "dark", "auto"].includes(mode)) mode = "light";
  const actual = resolveTheme(mode);
  document.documentElement.dataset.theme = actual;
  document.documentElement.dataset.themeMode = mode;
  // 主题包（自定义配色）：按实际深浅模式写入内联 CSS 变量；没启用主题包时只清理变量
  applyCustomTheme(S.db?.prefs, actual);
  if (S.db) S.db.prefs.theme = mode;
}

/** 毛玻璃开关：写 data-glass，CSS 据此切换模糊 / 纯色 */
/** 检测是否为软件渲染（无硬件 GPU）：软件 WebGL 渲染器 / 取不到 WebGL 上下文 */
function detectSoftwareGL() {
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl") || c.getContext("experimental-webgl");
    if (!gl) return true;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || "");
    return /swiftshader|basic render|llvmpipe|softpipe|software|microsoft basic/i.test(name);
  } catch {
    return true;
  }
}

export function applyGlass(on) {
  const glass = on !== false;
  document.documentElement.dataset.glass = glass ? "on" : "off";
  if (S.db) S.db.prefs.glass = glass;
}

// 自动模式下跟随系统深浅切换（只监听一次）
if (mql && !mql.__inkBound) {
  mql.__inkBound = true;
  const onChange = () => {
    if (S.db && S.db.prefs.theme === "auto") applyTheme("auto");
  };
  if (mql.addEventListener) mql.addEventListener("change", onChange);
  else if (mql.addListener) mql.addListener(onChange);
}

/* ---------------- 首次运行的示例内容 ---------------- */

function seedDb() {
  const nbId = uid("nb");
  const secMeet = uid("sec");
  const secProj = uid("sec");
  const pgWelcome = uid("pg");
  const pgMeeting = uid("pg");
  const pgPlan = uid("pg");

  const demoRows = [
    ["季度", "铜火锅", "电碳两用锅", "配件", "合计"],
    ["Q1", "128400", "86200", "23100", ""],
    ["Q2", "156800", "104500", "28900", ""],
    ["Q3", "142300", "121900", "31400", ""],
    ["Q4", "189600", "148700", "39800", ""],
    ["合计", "", "", "", ""],
  ];
  const demoFormulas = {
    "1:4": "=SUM(B2:D2)",
    "2:4": "=SUM(B3:D3)",
    "3:4": "=SUM(B4:D4)",
    "4:4": "=SUM(B5:D5)",
    "5:1": "=SUM(B2:B5)",
    "5:2": "=SUM(C2:C5)",
    "5:3": "=SUM(D2:D5)",
    "5:4": "=SUM(E2:E5)",
  };

  const pages = {};
  pages[pgWelcome] = {
    id: pgWelcome,
    notebookId: nbId,
    sectionId: secMeet,
    title: "欢迎使用墨云笔记",
    tags: ["入门", "重要"],
    created: Date.now() - 86400000 * 3,
    updated: Date.now() - 3600000,
    blocks: [
      {
        id: uid("b"),
        type: "text",
        x: 0, y: 0, w: 700,
        html:
          "这是你的第一页。点页面空白处即可开始写字；文字、表格、图片和手写都放在同一页。",
        size: 17,
      },
      {
        id: uid("b"),
        type: "text",
        x: 0, y: 106, w: 690,
        html:
          "<b>常用操作</b><br>1. 左侧新建笔记本 → 分区 → 页面；<br>2. 把 Excel 文件拖进页面，会显示表格预览，可转为在线表格编辑；<br>3. Ctrl+F 全局搜索，单元格里的文字也能搜到。",
        size: 14,
      },
      {
        id: uid("b"),
        type: "todo",
        x: 0, y: 236, w: 560,
        items: [
          { text: "拖一个 .xlsx 到页面，试试表格预览", done: false },
          { text: "给页面打上 #重要 标签", done: false },
          { text: "用 [[项目复盘]] 建立页面链接", done: false },
        ],
      },
      {
        id: uid("b"),
        type: "table",
        x: 0, y: 372, w: 700, h: 262,
        name: "季度销售示例.xlsx",
        mode: "embed",
        source: { path: "", ext: "xlsx" },
        sheets: [{ name: "销售", rows: demoRows, cols: 5 }],
        active: 0,
        density: "comfortable",
        headerRow: true,
        showRowNo: true,
        formulas: demoFormulas,
        truncated: false,
      },
      {
        id: uid("b"),
        type: "code",
        x: 0, y: 660, w: 560,
        lang: "快捷键",
        code: "Ctrl + N   新建页面\nCtrl + T   插入本地表格\nCtrl + F   全局搜索\nCtrl + Shift + M   手写模式",
      },
    ],
  };

  pages[pgMeeting] = {
    id: pgMeeting,
    notebookId: nbId,
    sectionId: secMeet,
    title: "11 月经营例会",
    tags: ["会议"],
    created: Date.now() - 86400000 * 2,
    updated: Date.now() - 7200000,
    blocks: [
      { id: uid("b"), type: "text", x: 0, y: 0, w: 700, html: "<b>时间</b>：11 月 28 日 10:00　<b>参与</b>：运营 / 客服 / 视觉", size: 14 },
      {
        id: uid("b"),
        type: "todo",
        x: 0, y: 52, w: 620,
        items: [
          { text: "主推三款锅的详情页换上新的场景图", done: true },
          { text: "双店价格表统一，以副店数据为准", done: true },
          { text: "48 小时内发货承诺写进详情首屏", done: false },
          { text: "整理 12 月大促排期，提前锁定库存", done: false },
        ],
      },
      { id: uid("b"), type: "text", x: 0, y: 216, w: 700, html: "<b>结论</b>：先把转化率拉起来，再谈投放。详情页的「锅体厚度 / 适用场景」需要一眼可见。", size: 14 },
    ],
  };

  pages[pgPlan] = {
    id: pgPlan,
    notebookId: nbId,
    sectionId: secProj,
    title: "产品路线图",
    tags: ["规划"],
    created: Date.now() - 86400000,
    updated: Date.now() - 1800000,
    blocks: [
      { id: uid("b"), type: "text", x: 0, y: 0, w: 700, html: "<b>Q4 目标</b>：把三款主推锅做成店铺搜索词的第一联想。", size: 15 },
      {
        id: uid("b"),
        type: "todo",
        x: 0, y: 62, w: 640,
        items: [
          { text: "黄铜一人一锅：主打「一人食也讲究」", done: false },
          { text: "老北京紫铜加厚锅：主打「铜的厚度」", done: false },
          { text: "插电电碳两用锅：主打「室内也能炭火感」", done: false },
        ],
      },
    ],
  };

  return {
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    notebooks: [
      {
        id: nbId,
        name: "工作笔记",
        color: "#1f7a6f",
        collapsed: false,
        sections: [
          { id: secMeet, name: "入门与会议", pages: [pgWelcome, pgMeeting] },
          { id: secProj, name: "项目 A", pages: [pgPlan] },
        ],
      },
    ],
    pages,
    trashed: [],
    prefs: { theme: "light", lastPage: pgWelcome, defaults: { fontFamily: "SimSun", fontSize: 14, lineHeight: 1.6, bold: false }, defaultsV2: true },
  };
}
