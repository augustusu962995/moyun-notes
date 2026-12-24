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

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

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
  if (t.length > 60) t = t.slice(0, 60);
  return t;
}

function uniqueName(used, name, ext) {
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

/** 单个页面 → 镜像文件（.md + .ink.json）；used 用于同分区内重名去重 */
function mirrorFilesForPage(p, dir, nbName, secName, used, includeJson = true) {
  const out = [];
  const name = uniqueName(used, safeName(p.title, "无标题页面"), ".md");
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
  if (includeJson) {
    const heavy = (p.blocks || []).some((b) => (b.html || "").length > 80000 || (b.dataUrl || "").length > 80000);
    out.push({ path: `${dir}/${name.replace(/\.md$/, ".ink.json")}`, content: heavy ? JSON.stringify(p) : JSON.stringify(p, null, 2) });
  }
  return out;
}

/** 构建完整镜像文件列表：path 相对 mirror/vault/，只用 `/` 分隔，不含 .. 或盘符 */
export function buildMirrorFiles(db) {
  const files = [];
  const pages = db?.pages || {};
  const walk = (sections, baseParts, nbName, visited) => {
    for (const sec of sections || []) {
      if (!sec || visited.has(sec.id)) continue;
      visited.add(sec.id);
      const parts = [...baseParts, safeName(sec.name, "未命名分区")];
      const dir = parts.join("/");
      const used = new Set();
      for (const pid of sec.pages || []) {
        const p = pages[pid];
        if (!p || p.deletedAt) continue;
        files.push(...mirrorFilesForPage(p, dir, nbName, sec.name || "", used));
      }
      walk(sec.children, parts, nbName, visited);
    }
  };
  for (const nb of db?.notebooks || []) {
    const nbName = nb.name || "未命名笔记本";
    walk(nb.sections, [safeName(nbName, "未命名笔记本")], nbName, new Set());
  }
  files.push({ path: "README.txt", content: README });
  return files;
}

/** 结构签名：笔记本/分区名称、页面集合与顺序、所属分区、页面标题及重名去重都影响镜像路径/文件名。
 *  任何一项变化 → 走一次全量重建（顺便清理已删除页面的旧镜像文件）。 */
function structureSignature(db) {
  const parts = [];
  const visited = new Set();
  const walk = (sections, nbName, pathParts) => {
    for (const sec of sections || []) {
      if (!sec || visited.has(sec.id)) continue;
      visited.add(sec.id);
      parts.push(`S:${nbName}|${pathParts.join("/")}|${sec.id}:${sec.name || ""}`);
      const used = new Set();
      for (const pid of sec.pages || []) {
        const p = db.pages?.[pid];
        if (!p || p.deletedAt) continue;
        const name = uniqueName(used, safeName(p.title, "无标题页面"), ".md");
        parts.push(`P:${sec.id}:${p.id}:${name}`);
      }
      walk(sec.children, nbName, [...pathParts, safeName(sec.name, "未命名分区")]);
    }
  };
  for (const nb of db?.notebooks || []) {
    const nbName = nb.name || "未命名笔记本";
    walk(nb.sections, nbName, [safeName(nbName, "未命名笔记本")]);
  }
  return parts.join("\n");
}

/** 页面内容指纹（用于判断是否需要重写该页镜像） */
function pageStamp(p) {
  let len = 0;
  for (const b of p.blocks || []) len += (b.html || "").length + (b.code || "").length + (b.dataUrl || "").length + 8;
  return `${p.updated || 0}|${(p.blocks || []).length}|${len}`;
}

let timer = null;
let idleHandle = null;
let structSig = "";
let written = new Map(); // pageId → pageStamp
let writing = false;
let pending = false;

/** 常规保存：只重写内容有变化页面的镜像文件（增量写入，不重建整个 vault） */
function buildPatchFiles(db) {
  const pages = db.pages || {};
  const files = [];
  const updated = [];
  const visited = new Set();
  const walk = (sections, nbName, baseParts) => {
    for (const sec of sections || []) {
      if (!sec || visited.has(sec.id)) continue;
      visited.add(sec.id);
      const dir = [...baseParts, safeName(sec.name, "未命名分区")].join("/");
      const used = new Set();
      for (const pid of sec.pages || []) {
        const p = pages[pid];
        if (!p || p.deletedAt) continue;
        const stamp = pageStamp(p);
        const dirty = written.get(p.id) !== stamp;
        if (dirty) {
          files.push(...mirrorFilesForPage(p, dir, nbName, sec.name || "", used));
          updated.push([p.id, stamp]);
        } else {
          // 未变化的页面也要占用文件名，保持与全量构建一致的重名编号
          uniqueName(used, safeName(p.title, "无标题页面"), ".md");
        }
      }
      walk(sec.children, nbName, [...baseParts, safeName(sec.name, "未命名分区")]);
    }
  };
  for (const nb of db?.notebooks || []) {
    const nbName = nb.name || "未命名笔记本";
    walk(nb.sections, nbName, [safeName(nbName, "未命名笔记本")]);
  }
  return { files, updated };
}

async function writeMirror() {
  if (!api.isTauri || !S?.db) return;
  if (writing) { pending = true; return; }
  writing = true;
  try {
    const db = S.db;
    const sig = structureSignature(db);
    if (sig !== structSig || !written.size) {
      // 首次 / 结构或标题变化：全量重建（清理删除页的旧镜像）
      const all = buildMirrorFiles(db);
      await api.writeMirror(all);
      structSig = sig;
      written = new Map();
      for (const p of Object.values(db.pages || {})) if (p && !p.deletedAt) written.set(p.id, pageStamp(p));
    } else {
      const { files, updated } = buildPatchFiles(db);
      if (files.length) {
        await api.writeMirrorPatch(files);
        for (const [id, stamp] of updated) written.set(id, stamp);
      }
    }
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
}
