/* Markdown 可读镜像
   ------------------------------------------------------------------
   每次保存后，把改动页面另写一份纯文本 .md 到
     %APPDATA%\com.inknote.app\mirror\vault\<笔记本>\<分区>\<页面>.md
   同名 .ink.json 保留完整块结构（坐标、表格样式等，便于程序还原）。
   目的：即使本软件停更或不再使用，笔记内容依然能用任何文本编辑器 / Markdown
   阅读器直接打开，不被 inknote.json 的黑盒格式锁死。

   性能：
   - 常规保存只重写「内容有变化的页面」的两个文件（增量写，不重建整个 vault）；
     笔记本/分区/页面标题/增删页面等结构变化时才做一次全量重建。
   - 大页面（内嵌多张图片等）的 .ink.json 用紧凑 JSON，避免每次保存都 pretty-print 数 MB。 */
import { S, on } from "./store.js";
import { pageToMarkdown } from "./exporters.js";
import * as api from "./api.js";

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const README = "这是墨云笔记自动生成的 Markdown 可读镜像（只读，每次保存后整体覆盖）。\n" +
  "结构：<笔记本>/<分区>/<页面>.md；同名 .ink.json 保留完整块结构（坐标、表格样式等）。\n" +
  "真正的数据主文件是上一级目录里的 inknote.json；本目录供脱离软件直接阅读与检索。\n";

export function safeName(s, fallback = "未命名") {
  let t = String(s ?? "")
    .replace(/[\\/:*?"<>|\r\n\t]/g, "_")
    .replace(/[\x00-\x1f]/g, "")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!t) t = fallback;
  if (WIN_RESERVED.test(t)) t = "_" + t;
  t = t.slice(0, 60).replace(/[\uD800-\uDBFF]$/, "").replace(/[. ]+$/g, "") || fallback;
  return t;
}

function uniqueName(used, name, ext = "") {
  let n = name;
  let i = 2;
  while (used.has((n + ext).toLowerCase())) n = `${name} (${i++})`;
  used.add((n + ext).toLowerCase());
  return n + ext;
}

function isoTime(p) {
  try {
    return new Date(p.updated || Date.now()).toISOString();
  } catch {
    return "";
  }
}

function mirrorFilesForPage({ p, dir, nbName, secName, name }) {
  const out = [];
  const fm = [
    "---",
    `id: ${JSON.stringify(p.id || "")}`,
    `title: ${JSON.stringify(p.title || "")}`,
    `notebook: ${JSON.stringify(nbName)}`,
    `section: ${JSON.stringify(secName || "")}`,
    `updated: ${isoTime(p)}`,
    p.tags?.length ? `tags: [${p.tags.map((t) => JSON.stringify(t)).join(", ")}]` : null,
    "---",
    "",
  ]
    .filter((x) => x !== null)
    .join("\n");
  out.push({ path: `${dir}/${name}`, content: fm + "\n" + pageToMarkdown(p) + "\n" });
  {
    const heavy = (p.blocks || []).some((b) => (b.html || "").length > 80000 || (b.dataUrl || "").length > 80000);
    out.push({ path: `${dir}/${name.replace(/\.md$/, ".ink.json")}`, content: heavy ? JSON.stringify(p) : JSON.stringify(p, null, 2) });
  }
  return out;
}

// 全量和增量共用路径分配。Windows 文件名不区分大小写，目录与文件共用命名空间。
function mirrorPlan(db) {
  const plan = [], seenSections = new Set(), seenPages = new Set();
  const books = new Set(["readme.txt"]);
  function walk(sections, base, nbName, names) {
    for (const sec of sections || []) {
      if (!sec || seenSections.has(sec)) continue;
      seenSections.add(sec);
      const dir = base + "/" + uniqueName(names, safeName(sec.name, "未命名分区"));
      const used = new Set();
      const stack = [...(sec.pages || [])].reverse();
      while (stack.length) {
        const id = stack.pop();
        const p = db.pages?.[id];
        if (!p || p.deletedAt || seenPages.has(id)) continue;
        seenPages.add(id);
        const name = uniqueName(used, safeName(p.title, "无标题页面"), ".md");
        used.add(name.replace(/\.md$/, ".ink.json").toLowerCase());
        plan.push({ p, dir, name, nbName, secName: sec.name || "" });
        for (let i = (p.children?.length ?? 0) - 1; i >= 0; --i) stack.push(p.children[i]);
      }
      walk(sec.children, dir, nbName, used);
    }
  }
  for (const nb of db?.notebooks || []) {
    const title = nb.name || "未命名笔记本";
    walk(nb.sections, uniqueName(books, safeName(title)), title, new Set());
  }
  return plan;
}

export function buildMirrorFiles(db, plan = mirrorPlan(db)) {
  return [...plan.flatMap(mirrorFilesForPage), { path: "README.txt", content: README }];
}

// 只保留变更检测指纹，避免在内存里长久保存一份完整的笔记副本。
function pageStamp(p) {
  const text = JSON.stringify(p);
  let a = 2166136261, b = 5381;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b, 33) ^ c;
  }
  return text.length + "/" + a + "/" + b;
}

let timer = null;
let idleHandle = null;
let structSig = "";
let written = new Map();
let writing = false;
let pending = false;

export async function writeMirror() {
  if (!api.isTauri || !S?.db) return;
  if (writing) { pending = true; return; }
  writing = true;
  try {
    const plan = mirrorPlan(S.db);
    const sig = JSON.stringify(plan.map(({p, dir, name, nbName, secName}) => [p.id, dir, name, nbName, secName]));
    // 调用桥接层之前记录快照，写入期间的编辑由下一轮处理。
    const stamps = new Map(plan.map(({p}) => [p.id, pageStamp(p)]));
    if (sig !== structSig) {
      const files = buildMirrorFiles(S.db, plan);
      if (await api.writeMirror(files) !== files.length) throw Error("镜像文件数不完整");
    } else {
      const files = plan.filter(({p}) => written.get(p.id) !== stamps.get(p.id)).flatMap(mirrorFilesForPage);
      for (let i = 0; i < files.length; i += 2000) {
        const batch = files.slice(i, i + 2000);
        if (await api.writeMirrorPatch(batch) !== batch.length) throw Error("增量镜像文件数不完整");
      }
    }
    structSig = sig;
    written = stamps;
  } catch (e) {
    try {
      console.warn("mirror skipped:", e?.message || e);
    } catch {}
  } finally {
    writing = false;
    if (pending) { pending = false; schedule(); }
  }
}

function schedule() {
  clearTimeout(timer);
  if (idleHandle && window.cancelIdleCallback) {
    try { cancelIdleCallback(idleHandle); } catch {}
    idleHandle = null;
  }
  timer = setTimeout(() => {
    timer = null;
    // 空闲时再写，避免和用户的下一次点击/拖动抢主线程
    if (window.requestIdleCallback) {
      idleHandle = requestIdleCallback(() => { idleHandle = null; writeMirror(); }, { timeout: 1200 });
    } else {
      writeMirror();
    }
  }, 700);
}

/** 在 boot 一开始调用（早于首次 saveNow），保证首次保存也会触发镜像写入 */
export function initMirror() {
  if (!api.isTauri) return;
  on("saved", schedule);
  on("sync-applied", schedule);
}
