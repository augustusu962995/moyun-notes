/* 应用内更新：检查 → 提示 → 带进度条下载 → 校验 → 换装重启 */
import { $, esc, toast, openModal, closeModal } from "./util.js";
import { S } from "./store.js";
import * as api from "./api.js";
import { BUILTIN_MANIFEST } from "./builtin-update.js";
import { CHANGELOG } from "./changelog.js";

const URL_KEY = "inknote.updateUrl";

/** 内置更新源（官方仓库 one1eno/inknote，公开匿名可读）。
 *  多源互为备份：某个被限流/网络不通时自动尝试下一个。
 *  1) Gitee contents API —— 返回 base64 内容，Rust 端已支持解码
 *  2) Gitee raw 直链 —— 跟随跳转到 CDN，走静态链路 */
export const DEFAULT_UPDATE_URLS = [
  "https://gitee.com/api/v5/repos/one1eno/inknote/contents/update/latest.json?ref=master",
  "https://gitee.com/one1eno/inknote/raw/master/update/latest.json",
];
export const DEFAULT_UPDATE_URL = DEFAULT_UPDATE_URLS[0];

/** 判断一个地址是不是"坏地址"（会导致 403/401，必须自愈回退）。
 *  - 带 access_token=（尤其空值）——Gitee 对空/无效 token 直接 403/401
 *  - 指向非官方仓库（历史上有用户填错成 cctvhome/inknote-release） */
function isBadUpdateUrl(u) {
  if (!u) return false;
  try {
    const lower = u.toLowerCase();
    if (/access_token=/.test(lower)) return true;         // 空 token 或任何 token 都不该出现在清单地址
    if (!/one1eno\/inknote/.test(lower)) return true;      // 不是官方仓库
  } catch {}
  return false;
}

/** 更新源地址列表：本机自定义（若合法）优先，随后内置源；坏地址自动清除。 */
export function getUpdateUrls() {
  const custom = (localStorage.getItem(URL_KEY) || "").trim();
  if (custom) {
    if (isBadUpdateUrl(custom)) {
      try { localStorage.removeItem(URL_KEY); } catch {}
    } else {
      return [custom, ...DEFAULT_UPDATE_URLS.filter((u) => u !== custom)];
    }
  }
  return DEFAULT_UPDATE_URLS.slice();
}

/** 兼容旧调用：返回单个地址（首选） */
export function getUpdateUrl() {
  return getUpdateUrls()[0];
}

export function setUpdateUrl(u) {
  const v = (u || "").trim();
  if (v) localStorage.setItem(URL_KEY, v);
  else try { localStorage.removeItem(URL_KEY); } catch {}
}

const isAndroid = /android/i.test(navigator.userAgent);

/* 已下载待安装的包 / 安装失败记录：持久化，避免用户取消安装后无限重弹下载框 */
const READY_KEY = "inknote.updateReady";
const FAIL_KEY = "inknote.updateFailed";
let readyShown = false;

function loadReady() {
  try { return JSON.parse(localStorage.getItem(READY_KEY) || "null"); } catch { return null; }
}
function saveReady(v) {
  try { v ? localStorage.setItem(READY_KEY, JSON.stringify(v)) : localStorage.removeItem(READY_KEY); } catch {}
}
function loadFail() {
  try { return localStorage.getItem(FAIL_KEY) || ""; } catch { return ""; }
}
function saveFail(v) {
  try { v ? localStorage.setItem(FAIL_KEY, v) : localStorage.removeItem(FAIL_KEY); } catch {}
}

const AUTO_DL_KEY = "inknote.autoDownloadUpdate";
let silentDownloading = "";

/** 自动静默下载更新包开关（本机私有，默认开启） */
export function autoDownloadEnabled() {
  try { return localStorage.getItem(AUTO_DL_KEY) !== "0"; } catch { return true; }
}
export function setAutoDownload(on) {
  try { localStorage.setItem(AUTO_DL_KEY, on ? "1" : "0"); } catch {}
}

/** 后台静默下载并校验：不弹进度窗，完成后给红点与轻提示，用户自行决定何时安装 */
export async function silentDownload(info) {
  if (!info?.file?.url || silentDownloading === info.version) return false;
  silentDownloading = info.version;
  try {
    const path = await api.downloadUpdate(info.file.url, info.file.size, info.file.sha256);
    pendingInstall = path;
    saveReady({ version: info.version, path });
    const btn = document.querySelector("#update-btn");
    if (btn) btn.classList.add("has-update");
    toast(`新版本 v${info.version} 已下载，可在「菜单 → 检查更新」里安装`, "ok");
    return true;
  } catch {
    return false; // 静默下载失败不打扰，手动检查仍可重试
  } finally {
    silentDownloading = "";
  }
}

let progUnlisten = null;
let pendingInstall = null; // 已下载待安装的更新文件路径
let autoRunning = false;

/** 调起安装；失败时记住版本号，自动更新不再反复打扰 */
async function installReady(ready) {
  try {
    if (isAndroid) toast("正在调起安装界面，请允许「安装未知应用」", "ok");
    else toast("正在重启安装新版本…", "ok");
    await api.applyUpdate(ready.path);
    return true;
  } catch (e) {
    saveFail(ready.version);
    toast(`安装失败：${e}`, "err");
    return false;
  }
}

/** 工具栏 ⟳ 点击：有已下载的包就直接安装，否则检查更新 */
export async function updateButtonClick() {
  const ready = loadReady();
  if (ready?.path) {
    await installReady(ready);
    return;
  }
  if (pendingInstall) {
    await installReady({ version: "", path: pendingInstall });
    return;
  }
  checkForUpdate(true);
}

/** 启动时/定时的自动更新：检查 → 开启静默下载时后台下载校验（不弹窗），完成后提示安装；
 *  关闭静默下载时沿用弹窗推送。用户点「以后再说」或安装失败过会记住该版本，不再打扰。 */
export async function autoUpdate() {
  if (autoRunning) return;
  autoRunning = true;
  try {
    // 已经有下载好的包：不再重复弹下载框，直接给安装入口（每个会话只提示一次）
    const ready = loadReady();
    if (ready?.path && ready.version) {
      const cur = await currentVersion();
      if (versionNewer(ready.version, cur)) {
        // 已有下载好的包：只给红点与一次轻提示，不弹窗打断
        const btn = document.querySelector("#update-btn");
        if (btn) btn.classList.add("has-update");
        if (!readyShown) {
          readyShown = true;
          toast(`新版本 v${ready.version} 已下载，可在「菜单 → 检查更新」里安装`, "ok");
        }
        return;
      }
      saveReady(null); // 已经装上了，清掉
    }
    const info = await checkUpdateAny();
    if (!info) return; // 已是最新
    let skipped = "";
    try { skipped = localStorage.getItem("inknote.updateSkipped") || ""; } catch {}
    if (skipped === info.version) return; // 用户已选择暂不更新该版本
    if (loadFail() === info.version) return; // 安装失败过，不再自动打扰（手动检查仍可重试）
    const btn = document.querySelector("#update-btn");
    if (btn) btn.classList.add("has-update");
    if (autoDownloadEnabled()) {
      await silentDownload(info);
    } else {
      showUpdateModal(info);
    }
  } catch (e) {
    // 自动更新失败不打扰用户，手动点 ⟳ 时会给明确提示
  } finally {
    autoRunning = false;
  }
}

export async function currentVersion() {
  try {
    return await api.appVersion();
  } catch {
    return "";
  }
}

/** 语义化版本比较：a 比 b 新则 true */
function versionNewer(a, b) {
  const parse = (s) => String(s || "").split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/** 汇总「从 current 到 latest 之间」所有版本的更新说明（跨多个版本时逐版本列全）。
 *  - 版本来自内置变更记录 CHANGELOG（由 tools/gen_changelog.py 从 CHANGELOG.md 生成）；
 *  - latest 本身不在记录里时（例如清单刚发、内置记录尚未跟上），把清单的 notes 补在最新一条；
 *  - 当前版本未知或记录缺失时，退回只显示 latest 的 notes。 */
export function collectUpdateNotes(current, latest, fallbackNotes = "") {
  const cur = String(current || "").trim();
  const top = String(latest || "").trim();
  const all = Array.isArray(CHANGELOG) ? CHANGELOG : [];
  // 当前版本未知时只显示最新版这一条，别把内置的全部历史版本一次性铺出来
  let list = cur
    ? all.filter((e) => e && e.version && e.notes
        && versionNewer(e.version, cur)
        && (!top || !versionNewer(e.version, top)))
    : all.filter((e) => e && e.version === top);
  if (top && !list.some((e) => e.version === top)) {
    list = [{ version: top, notes: fallbackNotes || "常规更新与问题修复" }, ...list];
  }
  if (!list.length) list = [{ version: top || cur || "", notes: fallbackNotes || "常规更新与问题修复" }];
  list = list.slice().sort((a, b) => (versionNewer(a.version, b.version) ? -1 : versionNewer(b.version, a.version) ? 1 : 0));
  return { versions: list, span: list.length };
}

/** 单版本说明 HTML：v1.3.83 起按「新功能 / 改进 / 修复」三段展示；旧版本按纯文本显示。 */
export function renderNotesHtml(entry) {
  const secs = entry?.sections;
  if (secs && ["新功能", "改进", "修复"].some((k) => Array.isArray(secs[k]) && secs[k].length)) {
    return ["新功能", "改进", "修复"].filter((k) => (secs[k] || []).length).map((k) =>
      `<div class="upd-sec"><h5>${k}</h5><ul>${secs[k].map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`
    ).join("");
  }
  return esc(entry?.notes || "常规更新与问题修复").replace(/\n/g, "<br>");
}

/** 更新说明 HTML：单个版本直接一段；跨多个版本时逐版本分段并标出版本号与日期。 */
export function updateNotesHtml(versions) {
  const list = Array.isArray(versions) ? versions : [];
  if (list.length <= 1) {
    return `<div class="upd-notes">${renderNotesHtml(list[0])}</div>`;
  }
  const secs = list.map((e) =>
    `<section class="upd-ver"><h4 class="upd-ver-title">v${esc(e.version)}${e.date ? `<span class="upd-ver-date">${esc(e.date)}</span>` : ""}</h4><div class="upd-ver-body">${renderNotesHtml(e)}</div></section>`
  ).join("");
  return `<div class="upd-notes upd-notes-multi">${secs}</div>`;
}

/** 用内置清单兜底：所有在线源都失败时，仍能发现新版本 */
function fromBuiltin() {
  const m = BUILTIN_MANIFEST;
  const key = /android/i.test(navigator.userAgent) ? "android" : "windows";
  const file = m.files?.[key];
  return { version: m.version, notes: m.notes || "", file, current: "", fromBuiltin: true };
}

/** 依次尝试多个更新源，返回首个成功结果；全部失败时用内置清单兜底。 */
let lastUpdateError = null;
export async function checkUpdateAny(onUnavailable) {
  const urls = getUpdateUrls();
  lastUpdateError = null;
  for (const src of urls) {
    try {
      const info = await api.checkUpdate(src);
      return info; // null = 源可用但已是最新版本
    } catch (e) {
      lastUpdateError = e;
      // 继续尝试下一个源
    }
  }
  // 所有在线源都失败：用内置清单判断是否有新版本
  const cur = await currentVersion();
  const m = BUILTIN_MANIFEST;
  if (m?.version && versionNewer(m.version, cur)) {
    const info = fromBuiltin();
    info.current = cur;
    return info;
  }
  onUnavailable?.();
  return null;
}
export function getLastUpdateError() { return lastUpdateError; }

export async function checkForUpdate(manual = false, isActive = () => true) {
  try {
    let unavailable = false;
    const info = await checkUpdateAny(() => { unavailable = true; });
    const ready = loadReady();
    const cur = await currentVersion();
    if (!isActive()) return;
    if (ready?.path && versionNewer(ready.version, cur) && (!info || !versionNewer(info.version, ready.version))) {
      showReadyModal(ready); // 已有下载好的包：直接给安装入口，不重复下载
      return;
    }
    if (info) {
      if (manual) showUpdateModal(info);
      else if (autoDownloadEnabled()) silentDownload(info);
      else showUpdateModal(info);
    } else if (manual) {
      if (unavailable) toast("无法连接更新服务器，请稍后重试", "err");
      else toast(`已是最新版本 v${cur}`, "ok");
    }
  } catch (e) {
    if (manual && isActive()) toast(`检查更新失败：${e}`, "err");
  }
}

function showUpdateModal(info) {
  const sizeMB = (info.file.size / 1024 / 1024).toFixed(1);
  const pack = collectUpdateNotes(info.current, info.version, info.notes);
  const spanTip = pack.span > 1
    ? `<p class="upd-meta upd-span-tip">本次跨 ${pack.span} 个版本（v${esc(pack.versions[pack.versions.length - 1].version)} → v${esc(info.version)}），以下列出沿途每个版本的全部更新说明：</p>`
    : "";
  openModal({
    title: `发现新版本 v${esc(info.version)}`,
    wide: true,
    body: `
      <div class="upd-body">
        <p class="upd-meta">当前版本 v${esc(info.current)} → 新版本 <b>v${esc(info.version)}</b> · 更新包 ${sizeMB} MB</p>
        ${spanTip}
        ${updateNotesHtml(pack.versions)}
        <div class="upd-progress" id="upd-progress" hidden>
          <div class="upd-bar"><div class="upd-fill" id="upd-fill"></div></div>
          <div class="upd-label" id="upd-label">准备下载…</div>
        </div>
      </div>`,
    foot: `
      <button class="btn" data-k="skip">以后再说</button>
      <button class="btn primary" data-k="dl" id="upd-dl">下载更新</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="skip"]').onclick = () => {
        try { localStorage.setItem("inknote.updateSkipped", info.version); } catch {}
        closeModal();
      };
      foot.querySelector('[data-k="dl"]').onclick = async () => {
        const dlBtn = foot.querySelector("#upd-dl");
        dlBtn.disabled = true;
        dlBtn.textContent = "下载中…";
        body.querySelector("#upd-progress").hidden = false;
        if (progUnlisten) Promise.resolve(progUnlisten).then((f) => f && f());
        progUnlisten = api.onUpdateProgress(({ received, total, percent }) => {
          body.querySelector("#upd-fill").style.width = `${percent}%`;
          body.querySelector("#upd-label").textContent =
            `${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · ${percent}%`;
        });
        try {
          const path = await api.downloadUpdate(info.file.url, info.file.size, info.file.sha256);
          if (progUnlisten) { Promise.resolve(progUnlisten).then((f) => f && f()); progUnlisten = null; }
          body.querySelector("#upd-fill").style.width = "100%";
          body.querySelector("#upd-label").textContent = "下载完成，已通过校验 ✔";
          dlBtn.hidden = true;
          const go = document.createElement("button");
          go.className = "btn primary";
          go.textContent = isAndroid ? "安装更新包" : "立即重启安装";
          go.onclick = async () => {
            go.disabled = true;
            go.textContent = "正在安装…";
            pendingInstall = path;
            if (isAndroid) saveReady({ version: info.version, path });
            const ok = await installReady({ version: info.version, path });
            if (isAndroid) {
              if (ok) toast("已调起系统安装，请在弹出的页面确认安装", "ok");
              closeModal();
            }
            // 桌面端会在这里退出并用新版本重启
            if (!ok) {
              go.disabled = false;
              go.textContent = isAndroid ? "安装更新包" : "立即重启安装";
            }
          };
          foot.querySelector('[data-k="skip"]').before(go);
          if (isAndroid) {
            // 说明文字放正文区（竖向堆叠），不能塞进底部按钮栏——
            // 底部是单行 flex，塞进去会把「安装更新 / 以后再说 / 下载中」挤成竖排。
            const hint = document.createElement("p");
            hint.className = "upd-meta";
            hint.textContent = "点击「安装更新包」后将弹出系统安装界面（首次需允许安装未知应用）";
            body.querySelector(".upd-body").appendChild(hint);
          }
        } catch (e) {
          if (progUnlisten) { Promise.resolve(progUnlisten).then((f) => f && f()); progUnlisten = null; }
          body.querySelector("#upd-label").textContent = `下载失败：${e}`;
          dlBtn.disabled = false;
          dlBtn.textContent = "重试下载";
        }
      };
    },
  });
}

/** 已经下载好更新包：只给安装入口，不再重复下载 */
function showReadyModal(ready) {
  openModal({
    title: `新版本 v${esc(ready.version)} 已下载`,
    wide: true,
    body: `<div class="upd-body"><p class="upd-meta">更新包已下载并通过校验，可直接安装。</p></div>`,
    foot: `
      <button class="btn" data-k="skip">以后再说</button>
      <button class="btn primary" data-k="go">安装更新包</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="skip"]').onclick = () => {
        try { localStorage.setItem("inknote.updateSkipped", ready.version); } catch {}
        closeModal();
      };
      foot.querySelector('[data-k="go"]').onclick = async () => {
        const go = foot.querySelector('[data-k="go"]');
        go.disabled = true;
        go.textContent = "正在安装…";
        const ok = await installReady(ready);
        if (ok) closeModal();
        else {
          go.disabled = false;
          go.textContent = "安装更新包";
        }
      };
    },
  });
}

export function openUpdateSourceModal() {
  openModal({
    title: "软件更新设置",
    wide: true,
    body: `
      <div class="sync-form">
        <p class="sync-tip">软件已内置官方更新源（one1eno/inknote），每次启动自动检查。一般无需填写。若你有自建更新源，可填 raw / contents 地址；填错的地址（如带 access_token）会自动忽略并回退内置源。</p>
        <label class="sync-enable"><input type="checkbox" id="upd-auto-dl" ${autoDownloadEnabled() ? "checked" : ""}> 自动静默下载更新包（后台下载并校验，不弹窗打断；完成后在「菜单 → 检查更新」里安装）</label>
        <label>自定义更新清单地址（可选，latest.json 链接）
          <input id="upd-url" value="${esc(localStorage.getItem(URL_KEY) || "")}" placeholder="${esc(DEFAULT_UPDATE_URL)}" />
          <div class="sync-meta" style="margin-top:4px">留空 = 使用内置官方源（推荐）。内置多个源互为备份，某个被限流会自动换下一个。</div>
        </label>
        <div class="sync-row">
          <button class="btn" data-k="save">保存并检查</button>
        </div>
        <div class="sync-meta">清单格式：{"version":"1.2.0","notes":"更新说明","files":{"windows":{"url":"…exe","size":123,"sha256":"…"},"android":{"url":"…apk","size":456,"sha256":"…"}}}</div>
      </div>`,
    foot: `<button class="btn" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      body.querySelector('[data-k="save"]').onclick = () => {
        const u = body.querySelector("#upd-url").value.trim();
        setUpdateUrl(u);
        setAutoDownload(body.querySelector("#upd-auto-dl").checked);
        closeModal();
        autoUpdate();           // 按当前开关执行静默下载或弹窗检查
      };
    },
  });
}

export function initUpdater() {
  // 浏览器预览模式（无桌面壳）：没有安装包与替换能力，不自动检查更新，避免误弹更新框
  if (!api.isTauri) return;
  // 启动 5 秒后自动检查并及时推送，之后每 2 小时一次；回到前台也再查一次
  setTimeout(() => autoUpdate(), 5000);
  setInterval(() => autoUpdate(), 2 * 3600 * 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) setTimeout(() => autoUpdate(), 800);
  });
}
