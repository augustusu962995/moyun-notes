/* Tauri 桥接层：桌面版走 Rust 命令；浏览器里自动降级到 localStorage（便于界面调试） */

const T = window.__TAURI__ || null;
export const isTauri = !!T;
const invoke = T ? T.core.invoke : null;
export const dialog = T ? T.dialog : null;

const LS_KEY = "inknote.dev.db";
const b64 = (buf) => {
  let s = "";
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
};

async function fileToB64(file) {
  return b64(await file.arrayBuffer());
}

/* ---------- 工作区 ---------- */
export async function wsInfo() {
  if (isTauri) return invoke("ws_info");
  return { dir: "（浏览器预览模式：数据存在 localStorage）", data_file: LS_KEY, asset_dir: "-" };
}

export async function loadDb() {
  if (isTauri) return invoke("load_db");
  const raw = localStorage.getItem(LS_KEY);
  if (raw === null) return "null";
  if (raw.trim() === "null") throw new Error("本地笔记数据为空，已暂停保存");
  return raw;
}

export async function recoverDb(token = null) {
  if (!isTauri) throw new Error("浏览器预览模式无法读取桌面备份");
  return invoke("recover_db", { token });
}

let writeQueue = Promise.resolve();
export async function saveDb(json, syncPull = false) {
  if (isTauri) {
    const write = writeQueue.then(() => invoke("save_db", { json, syncPull }));
    writeQueue = write.catch(() => {});
    return write;
  }
  localStorage.setItem(LS_KEY, json);
  return { saved_at: Date.now() };
}

/** 写入 Markdown 可读镜像（files: [{ path, content }]，path 相对 mirror/vault/）。
 *  浏览器预览模式没有本地文件系统，直接跳过。 */
export async function writeMirror(files) {
  if (isTauri) return invoke("write_mirror", { files });
  return 0;
}

/** 增量镜像：只写入改动页面对应的文件，不重建整个 vault */
export async function writeMirrorPatch(files) {
  if (isTauri) return invoke("write_mirror_patch", { files });
  return 0;
}

/** 把 base64 图片写入 assets/（内容寻址去重），返回资产文件名 */
export async function storeAssetB64(name, b64) {
  if (isTauri) return invoke("store_asset_b64", { name, b64 });
  return "";
}

/* ---------- 表格解析 ---------- */
export async function importTable(path) {
  return invoke("import_table", { path });
}

export async function importTableBytes(name, file) {
  if (isTauri) {
    return invoke("import_table_bytes", { name, b64: await fileToB64(file) });
  }
  const text = await file.text();
  const rows = parseCsvJs(text);
  return { path: name, name, ext: (name.split(".").pop() || "").toLowerCase(), sheets: [{ name: "Sheet1", rows, cols: Math.max(...rows.map(r => r.length), 0) }], truncated: false, merged: [] };
}

export async function parseTableText(text) {
  if (isTauri) return invoke("parse_table_text", { text });
  return parseCsvJs(text);
}

function parseCsvJs(text) {
  const delim = text.includes("\t") ? "\t" : text.includes(";") ? ";" : ",";
  return text.split(/\r?\n/).filter((l) => l.length).map((l) => {
    if (delim !== ",") return l.split(delim);
    const out = []; let cur = ""; let q = false;
    for (let i = 0; i < l.length; i++) {
      const c = l[i];
      if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true;
      else if (c === ",") { out.push(cur); cur = ""; }
      else cur += c;
    }
    out.push(cur);
    return out;
  });
}

/* ---------- 附件 ---------- */
export async function importAsset(path) {
  return invoke("import_asset", { path });
}

export async function importAssetFile(file) {
  if (isTauri) return invoke("import_asset_bytes", { name: file.name, b64: await fileToB64(file) });
  const dataUrl = await new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(file);
  });
  return { asset: file.name, name: file.name, size: file.size, mime: file.type, data_url: dataUrl };
}

export async function assetData(asset) {
  if (isTauri) return invoke("asset_data", { asset });
  return "";
}

export async function copyAssetOut(asset, dest) {
  return invoke("copy_asset_out", { asset, dest });
}

/** 把内嵌附件文件放进系统剪贴板（Windows：资源管理器/聊天窗口可 Ctrl+V 粘贴该文件，文件名保持原名） */
export async function copyAssetToClipboard(asset, name) {
  if (!isTauri) throw new Error("浏览器预览模式不支持复制附件");
  return invoke("copy_asset_to_clipboard", { asset, name: String(name || "附件") });
}

/* ---------- 版本 ---------- */
export async function saveVersion(pageId, json) {
  if (isTauri) return invoke("save_version", { pageId, json });
  const key = `inknote.ver.${pageId}`;
  const list = JSON.parse(localStorage.getItem(key) || "[]");
  list.unshift({ ts: String(Date.now()), json });
  localStorage.setItem(key, JSON.stringify(list.slice(0, 20)));
}

export async function listVersions(pageId) {
  if (isTauri) return invoke("list_versions", { pageId });
  const key = `inknote.ver.${pageId}`;
  return JSON.parse(localStorage.getItem(key) || "[]").map((v) => ({ ts: v.ts, size: v.json.length, label: new Date(Number(v.ts)).toLocaleString("zh-CN") }));
}

export async function readVersion(pageId, ts) {
  if (isTauri) return invoke("read_version", { pageId, ts });
  const key = `inknote.ver.${pageId}`;
  const item = JSON.parse(localStorage.getItem(key) || "[]").find((v) => v.ts === ts);
  return item ? item.json : "null";
}

/* ---------- 文件 ---------- */
export async function writeTextFile(path, content) {
  return invoke("write_text_file", { path, content });
}

export async function appVersion() {
  return invoke("app_version");
}

/* ---------- 系统扩展：开机自启 / AI ---------- */
export async function getAutostart() {
  if (!isTauri) return { enabled: false, supported: false };
  return invoke("get_autostart");
}
export async function setAutostart(enabled) {
  if (!isTauri) return { enabled: false, supported: false };
  return invoke("set_autostart", { enabled });
}
export async function aiTest(cfg) {
  return invoke("ai_test", { cfg });
}
export async function aiListModels(cfg) {
  return invoke("ai_list_models", { cfg });
}
/** 分项连通性测试：kind = "chat" | "vision" | "audio" */
export async function aiProbe(cfg, kind) {
  return invoke("ai_probe", { cfg, kind });
}
export async function aiChat(cfg, system, user, maxTokens = 800) {
  return invoke("ai_chat", { cfg, system, user, maxTokens });
}
export async function aiVision(cfg, system, prompt, images, maxTokens = 1400) {
  return invoke("ai_vision", { cfg, system, prompt, images, maxTokens });
}
export async function aiTranscribe(cfg, dataUrl, filename, language = "zh") {
  return invoke("ai_transcribe", { cfg, dataUrl, filename, language });
}

/** 直接对本地录音文件做语音转写（Android 原生录音文件在应用私有目录，免去大 base64 传 IPC） */
export async function aiTranscribeFile(cfg, path, filename, language = "zh") {
  return invoke("ai_transcribe_file", { cfg, path, filename, language });
}

/* ---------- 手机端原生录音（Android RecorderPlugin） ---------- */
export async function recStart() { return invoke("rec_start"); }
export async function recPause() { return invoke("rec_pause"); }
export async function recResume() { return invoke("rec_resume"); }
export async function recStop() { return invoke("rec_stop"); }
export async function recCancel() { return invoke("rec_cancel"); }
/** 分段录音：收尾当前片段并立刻开下一段（返回刚完成片段路径，供实时转写） */
export async function recRotate() { return invoke("rec_rotate"); }
export async function recCleanup(paths) { return invoke("rec_cleanup", { paths: paths || [] }); }
export async function recAmp() { return invoke("rec_amp"); }

/** 把录好的音频入库为资产（不回传大 base64） */
export async function storeRecordingAsset(path, name) {
  return invoke("store_recording_asset", { path, name });
}

export async function checkUpdate(source) {
  return invoke("check_update", { source });
}

export async function downloadUpdate(url, size, sha256) {
  return invoke("download_update", { url, size, sha256 });
}

export async function applyUpdate(path) {
  // Android：走专用安装插件（FileProvider content:// URI + APK MIME + 读取授权），
  // 通用 apply_update 的 file:// + ACTION_VIEW 系统安装器不认。
  if (isAndroid()) {
    return invoke("install_apk", { path });
  }
  return invoke("apply_update", { path });
}

function isAndroid() {
  return /android/i.test(navigator.userAgent);
}

export function onUpdateProgress(cb) {
  if (!window.__TAURI__?.event) return () => {};
  return window.__TAURI__.event.listen("update-progress", (e) => cb(e.payload));
}

export async function cosTest(cfg) {
  return invoke("cos_test", { cfg });
}

export async function cosPush(dir, cfg, device, rev, since, baseHash) {
  return invoke("cos_push", { dir, cfg, device, rev, since, baseHash });
}

export async function cosCheck(cfg) {
  return invoke("cos_check", { cfg });
}

export async function cosPull(dir, cfg, rev, assets, updatedAt) {
  return invoke("cos_pull", { dir, cfg, rev, assets, updatedAt });
}

/* ---------- WebDAV（坚果云等）云同步 ---------- */
export async function webdavTest(cfg) {
  return invoke("webdav_test", { cfg });
}

export async function webdavPush(dir, cfg, device, rev, since, baseHash) {
  return invoke("webdav_push", { dir, cfg, device, rev, since, baseHash });
}

export async function webdavCheck(cfg) {
  return invoke("webdav_check", { cfg });
}

export async function webdavPull(dir, cfg, rev, assets, updatedAt) {
  return invoke("webdav_pull", { dir, cfg, rev, assets, updatedAt });
}

export async function readDocx(path) {
  if (!isTauri) throw new Error("浏览器预览模式不支持 Word 预览");
  return invoke("read_docx", { path });
}

/* ---------- 网页剪藏 / 系统 OCR / OneNote .one 导入 ---------- */
export async function clipFetch(url) {
  if (!isTauri) throw new Error("浏览器预览模式无法联网，请在桌面版使用网页剪藏");
  return invoke("clip_fetch", { url });
}

export async function clipImage(url, referer = "") {
  if (!isTauri) throw new Error("浏览器预览模式无法下载图片，请在桌面版使用网页剪藏");
  return invoke("clip_image", { url, referer });
}

export async function systemOcr(dataUrl, name = "image.png") {
  if (!isTauri) throw new Error("系统 OCR 仅在桌面版可用");
  return invoke("system_ocr", { dataUrl, name });
}

export async function importOne(path) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导入 .one，请在桌面版使用");
  return invoke("import_one", { path });
}

export async function importOneBytes(name, file) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导入 .one，请在桌面版使用");
  return invoke("import_one_bytes", { name, b64: await fileToB64(file) });
}

export async function openUrl(url) {
  const u = String(url || "").trim();
  if (!u) return false;
  if (isTauri) return invoke("open_url", { url: u });
  window.open(u, "_blank", "noopener,noreferrer");
  return true;
}

/* ---------- 外部笔记仓库迁移：Obsidian 仓库文件夹 / Notion 导出 ZIP ---------- */
export async function importMarkdownFolder(path) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导入文件夹，请在桌面版使用");
  return invoke("import_markdown_folder", { path });
}

export async function importNotionZip(path) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导入 Notion ZIP，请在桌面版使用");
  return invoke("import_notion_zip", { path });
}

export async function exportVaultZip(path, files, assets) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导出仓库 ZIP，请在桌面版使用");
  return invoke("export_vault_zip", { path, files, assets });
}

export async function importAssetB64(name, b64) {
  if (!isTauri) throw new Error("浏览器预览模式不支持导入附件");
  return invoke("import_asset_b64", { name, b64 });
}

export async function readTextFile(path) {
  if (isTauri) return invoke("read_text_file", { path });
  return "";
}

export async function assetPath(asset) {
  return invoke("asset_path", { asset });
}

export async function fileMtime(path) {
  return invoke("file_mtime", { path });
}

export async function openExternal(path) {
  return invoke("open_external", { path });
}

export async function prepareExternal(blockId, asset, name) {
  return invoke("prepare_external", { blockId, asset, name });
}

export async function prepareExternalFrom(blockId, src, name, dir) {
  return invoke("prepare_external_from", { blockId, src, name, dir });
}

export async function copyIntoAsset(asset, from) {
  return invoke("copy_into_asset", { asset, from });
}

export async function tableToTemp(blockId, name, sheets) {
  return invoke("table_to_temp", { blockId, name, sheets });
}

export async function syncSheet(path, sheet, edits) {
  if (!isTauri) throw new Error("浏览器预览模式不支持写回源文件");
  return invoke("sync_sheet", { path, sheet, edits });
}

export async function exportXlsx(path, sheets) {
  return invoke("export_xlsx", { path, sheets });
}

export async function revealPath(path) {
  if (isTauri) return invoke("reveal_path", { path });
}

/* ---------- 对话框 ---------- */
export async function pickFolder({ title = "选择文件夹" } = {}) {
  if (!dialog) return null;
  return dialog.open({ directory: true, multiple: false, title });
}

export async function pickFile({ filters, multiple = false } = {}) {
  if (!dialog) return null;
  return dialog.open({ multiple, filters, title: "选择文件" });
}

export async function pickSave({ defaultPath, filters }) {
  if (!dialog) return null;
  return dialog.save({ defaultPath, filters, title: "保存为" });
}
