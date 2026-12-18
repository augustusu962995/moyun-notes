/* Markdown 可读镜像
   ------------------------------------------------------------------
   每次保存后，把全部页面另写一份纯文本 .md 到
     %APPDATA%\com.inknote.app\mirror\vault\<笔记本>\<分区>\<页面>.md
   同名 .ink.json 保留完整块结构（坐标、表格样式等，便于程序还原）。
   目的：即使本软件停更或不再使用，笔记内容依然能用任何文本编辑器 / Markdown
   阅读器直接打开，不被 inknote.json 的黑盒格式锁死。 */
import { S, on } from "./store.js";
import { pageToMarkdown } from "./exporters.js";
import * as api from "./api.js";

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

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

/** 构建镜像文件列表：path 相对 mirror/vault/，只用 `/` 分隔，不含 .. 或盘符 */
export function buildMirrorFiles(db) {
  const files = [];
  const pages = db?.pages || {};
  const iso = (p) => {
    try {
      return new Date(p.updated || Date.now()).toISOString();
    } catch {
      return "";
    }
  };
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
        const name = uniqueName(used, safeName(p.title, "无标题页面"), ".md");
        const fm = [
          "---",
          `id: ${JSON.stringify(p.id || pid)}`,
          `title: ${JSON.stringify(p.title || "")}`,
          `notebook: ${JSON.stringify(nbName)}`,
          `section: ${JSON.stringify(sec.name || "")}`,
          `updated: ${iso(p)}`,
          p.tags?.length ? `tags: [${p.tags.map((t) => JSON.stringify(t)).join(", ")}]` : null,
          "---",
          "",
        ]
          .filter((x) => x !== null)
          .join("\n");
        files.push({ path: `${dir}/${name}`, content: fm + "\n" + pageToMarkdown(p) + "\n" });
        files.push({ path: `${dir}/${name.replace(/\.md$/, ".ink.json")}`, content: JSON.stringify(p, null, 2) });
      }
      walk(sec.children, parts, nbName, visited);
    }
  };
  for (const nb of db?.notebooks || []) {
    const nbName = nb.name || "未命名笔记本";
    walk(nb.sections, [safeName(nbName, "未命名笔记本")], nbName, new Set());
  }
  files.push({
    path: "README.txt",
    content:
      "这是墨云笔记自动生成的 Markdown 可读镜像（只读，每次保存后整体覆盖）。\n" +
      "结构：<笔记本>/<分区>/<页面>.md；同名 .ink.json 保留完整块结构（坐标、表格样式等）。\n" +
      "真正的数据主文件是上一级目录里的 inknote.json；本目录供脱离软件直接阅读与检索。\n",
  });
  return files;
}

let timer = null;
async function writeMirror() {
  if (!api.isTauri || !S.db) return;
  try {
    await api.writeMirror(buildMirrorFiles(S.db));
  } catch (e) {
    try {
      console.warn("mirror skipped:", e?.message || e);
    } catch {}
  }
}

/** 在 boot 一开始调用（早于首次 saveNow），保证首次保存也会触发镜像写入 */
export function initMirror() {
  if (!api.isTauri) return;
  on("saved", () => {
    clearTimeout(timer);
    timer = setTimeout(writeMirror, 1200);
  });
}
