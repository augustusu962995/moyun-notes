/* 应用内更新：检查 → 提示 → 带进度条下载 → 校验 → 换装重启 */
import { $, esc, toast, openModal, closeModal } from "./util.js";
import { S } from "./store.js";
import { flushLocalWrites, hasPendingWrites } from "./close-guard.js";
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
let readyShown = "";
let memoryReady;

function loadReady() {
  if (memoryReady !== undefined) return memoryReady;
  try { return JSON.parse(localStorage.getItem(READY_KEY) || "null"); } catch { return null; }
}
function saveReady(v) {
  try {
    if (v) localStorage.setItem(READY_KEY, JSON.stringify(v));
    else localStorage.removeItem(READY_KEY);
    memoryReady = undefined;
  } catch { memoryReady = v; }
}
function loadFail() {
  try { return localStorage.getItem(FAIL_KEY) || ""; } catch { return ""; }
}
function saveFail(v) {
  try { v ? localStorage.setItem(FAIL_KEY, v) : localStorage.removeItem(FAIL_KEY); } catch {}
}

const AUTO_DL_KEY = "inknote.autoDownloadUpdate";
let activeDownload = null;
let installing = false;

/** 自动静默下载更新包开关（本机私有，默认开启） */
export function autoDownloadEnabled() {
  try { return localStorage.getItem(AUTO_DL_KEY) !== "0"; } catch { return true; }
}
export function setAutoDownload(on) {
  try { localStorage.setItem(AUTO_DL_KEY, on ? "1" : "0"); } catch {}
}

// 两个平台各自复用一个下载路径。不同版本不能同时写入，同一包共享一次下载。
function matchesFile(ready, info) {
  return ready?.version === info.version && ready.size === info.file.size
    && ready.sha256 === info.file.sha256.toLowerCase();
}

function downloadPackage(info) {
  if (installing) throw new Error("正在安装更新，请稍后重试");
  if (activeDownload) {
    if (matchesFile(activeDownload, info)) return activeDownload.promise;
    throw new Error("另一个更新包正在下载，请稍后重试");
  }
  const previous = loadReady();
  if (previous?.path && matchesFile(previous, info)) return Promise.resolve(previous);
  if (previous?.version && versionNewer(previous.version, info.version)) {
    throw new Error("已有更高版本，请重新检查更新");
  }
  const {url, size, sha256} = info.file;
  const meta = {version: info.version, size, sha256: sha256.toLowerCase()};
  // 覆盖固定路径前先撤销旧记录，失败时也不能用旧版本号安装新文件。
  saveReady(null);
  const promise = api.downloadUpdate(url, size, sha256).then(path => {
    if (!path) throw new Error("未取得安装包路径");
    if (activeDownload?.conflict) throw new Error("安装包校验信息冲突，请重新检查更新");
    const ready = {...meta, path};
    saveReady(ready);
    return ready;
  }).finally(() => { activeDownload = null; });
  activeDownload = {...meta, promise};
  return promise;
}

export async function silentDownload(info) {
  if (!info?.file?.url || activeDownload || installing) return false;
  try {
    await downloadPackage(info);
    document.querySelector("#update-btn")?.classList.add("has-update");
    readyShown = info.version;
    toast(`新版本 v${info.version} 已下载，可在「菜单 → 检查更新」里安装`, "ok");
    return true;
  } catch {
    return false;
  }
}

let autoRunning = false;

function usableReady(cur, info = null) {
  const ready = loadReady();
  if (!cur || !ready?.path) return null;
  if (!versionNewer(ready.version, cur) || (info && info.version === ready.version && !matchesFile(ready, info))) {
    saveReady(null);
    return null;
  }
  return ready;
}

function samePackage(a, b) {
  return !!a && a.path === b.path && a.version === b.version
    && a.sha256 === b.sha256 && a.size === b.size;
}

async function installReady(ready) {
  if (installing) return false;
  installing = true;
  try {
    if (S.migrating) {
      toast("正在迁移笔记，请完成后再安装", "err");
      return false;
    }
    // 立即捕获正在进行的保存，不能先等待版本查询，否则可能漏掉失败的设置写入。
    if (hasPendingWrites()) toast("正在保存笔记和同步设置…");
    let cur = "";
    const versionCheck = currentVersion().then(v => { cur = v; });
    if (!await flushLocalWrites(versionCheck) || S.migrating) {
      toast("未能确认笔记或同步设置已保存，已暂停安装。请检查保存状态后重试", "err");
      return false;
    }
    const latest = usableReady(cur);
    if (activeDownload || !samePackage(latest, ready)) {
      toast("无法确认待安装版本，请重新检查更新", "err");
      return false;
    }
    if (isAndroid) toast("正在调起安装界面，请允许「安装未知应用」", "ok");
    else toast("正在重启安装新版本…", "ok");
    await api.applyUpdate(ready.path);
    saveFail(null);
    return true;
  } catch (e) {
    saveReady(null);
    saveFail(ready.version);
    toast(`安装失败，请重新检查并下载更新：${e}`, "err");
    return false;
  } finally {
    installing = false;
  }
}

export async function updateButtonClick() {
  if (activeDownload) {
    toast("更新包正在下载，请稍候");
    return;
  }
  const ready = loadReady();
  if (ready?.path) return installReady(ready);
  return checkForUpdate(true);
}

/** 启动时/定时的自动更新：检查 → 开启静默下载时后台下载校验（不弹窗），完成后提示安装；
 *  关闭静默下载时沿用弹窗推送。用户点「以后再说」或安装失败过会记住该版本，不再打扰。 */
export async function autoUpdate() {
  if (autoRunning) return;
  autoRunning = true;
  try {
    const info = await checkUpdateAny();
    const cur = await currentVersion();
    if (!cur || installing || activeDownload) return;
    const ready = usableReady(cur, info);
    if (ready && (!info || !versionNewer(info.version, ready.version))) {
      document.querySelector("#update-btn")?.classList.add("has-update");
      if (readyShown !== ready.version) {
        readyShown = ready.version;
        toast(`新版本 v${ready.version} 已下载，可在「菜单 → 检查更新」里安装`, "ok");
      }
      return;
    }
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

// 两个官方入口可能在不同时间刷新。原生层返回 null 只代表该入口没有新版。
let lastUpdateError = null;
const pendingChecks = new Map();
function querySource(src) {
  if (pendingChecks.has(src)) return pendingChecks.get(src);
  let timer;
  const operation = Promise.race([
    api.checkUpdate(src),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("更新源响应超时")), 12000);
    }),
  ]).then(info => {
    if (info === null) return null;
    if (!info?.version || !info.file?.url || !Number.isSafeInteger(info.file.size)
        || info.file.size <= 0 || !/^[a-f0-9]{64}$/i.test(info.file.sha256 || "")) {
      throw new Error("更新清单缺少有效的安装包信息");
    }
    return info;
  }).finally(() => {
    clearTimeout(timer);
    pendingChecks.delete(src);
  });
  pendingChecks.set(src, operation);
  return operation;
}

export async function checkUpdateAny(onUnavailable, onPartial) {
  const urls = getUpdateUrls();
  lastUpdateError = null;
  // 自定义清单可以固定发布渠道，只有读取失败才转到官方渠道。
  if (!DEFAULT_UPDATE_URLS.includes(urls[0])) {
    try { return await querySource(urls.shift()); }
    catch (e) { lastUpdateError = e; }
  }
  const results = await Promise.allSettled(urls.map(querySource));
  const valid = results.filter(r => r.status === "fulfilled");
  const errors = results.filter(r => r.status === "rejected");
  if (errors.length) lastUpdateError = errors[0].reason;
  if (valid.length) {
    const offers = valid.map(r => r.value).filter(Boolean);
    const best = offers.reduce((a, b) => !a || versionNewer(b.version, a.version) ? b : a, null);
    if (best && offers.some(x => x.version === best.version &&
        (x.file.size !== best.file.size || x.file.sha256.toLowerCase() !== best.file.sha256.toLowerCase()))) {
      if (loadReady()?.version === best.version) saveReady(null);
      if (activeDownload?.version === best.version) activeDownload.conflict = true;
      lastUpdateError = new Error("同一版本的安装包校验信息不一致，已停止更新，请稍后重试");
      throw lastUpdateError;
    }
    if (!best && errors.length) onPartial?.();
    return best;
  }
  const cur = await currentVersion();
  const m = BUILTIN_MANIFEST;
  if (cur && m?.version && versionNewer(m.version, cur) && fromBuiltin().file) {
    return { ...fromBuiltin(), current: cur };
  }
  onUnavailable?.();
  return null;
}
export function getLastUpdateError() { return lastUpdateError; }

export async function checkForUpdate(manual = false, isActive = () => true) {
  try {
    let unavailable = false, partial = false;
    const info = await checkUpdateAny(() => { unavailable = true; }, () => { partial = true; });
    const cur = await currentVersion();
    if (!isActive()) return;
    const ready = usableReady(cur, info);
    if (ready?.path && versionNewer(ready.version, cur) && (!info || !versionNewer(info.version, ready.version))) {
      showReadyModal(ready); // 已有下载好的包：直接给安装入口，不重复下载
      return;
    }
    if (info && cur) {
      if (manual) showUpdateModal(info);
      else if (autoDownloadEnabled()) silentDownload(info);
      else showUpdateModal(info);
    } else if (manual) {
      if (unavailable) toast("无法连接更新服务器，请稍后重试", "err");
      else if (partial) toast("部分更新源无法连接，其余来源暂未发现新版");
      else if (!cur) toast("无法读取本机版本，请稍后重试", "err");
      else toast(`当前版本 v${cur}，暂未发现新版`, "ok");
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
        if (dlBtn.disabled) return;
        dlBtn.disabled = true;
        dlBtn.textContent = "下载中…";
        body.querySelector("#upd-progress").hidden = false;
        const visible = () => foot.querySelector("#upd-dl") === dlBtn && !$("#modal-overlay").hidden;
        const listener = Promise.resolve().then(() => api.onUpdateProgress(({ received, total, percent }) => {
          if (!visible()) return;
          body.querySelector("#upd-fill").style.width = `${percent}%`;
          body.querySelector("#upd-label").textContent =
            `${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · ${percent}%`;
        })).catch(() => null);
        try {
          const ready = await downloadPackage(info);
          if (!visible()) return;
          body.querySelector("#upd-fill").style.width = "100%";
          body.querySelector("#upd-label").textContent = "下载完成，已通过校验 ✔";
          dlBtn.hidden = true;
          const go = document.createElement("button");
          go.className = "btn primary";
          go.textContent = isAndroid ? "安装更新包" : "立即重启安装";
          go.onclick = async () => {
            go.disabled = true;
            go.textContent = "正在安装…";
            const ok = await installReady(ready);
            if (!visible()) return;
            if (isAndroid && ok) {
              toast("已调起系统安装，请在弹出的页面确认安装", "ok");
              closeModal();
            }
            // 桌面端会在这里退出并用新版本重启
            if (!ok && samePackage(loadReady(), ready)) {
              go.disabled = false;
              go.textContent = "重试安装";
            } else if (!ok) {
              go.remove();
              dlBtn.hidden = false;
              dlBtn.disabled = false;
              dlBtn.textContent = "重新下载";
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
          if (!visible()) return;
          body.querySelector("#upd-label").textContent = `下载失败：${e}`;
          dlBtn.disabled = false;
          dlBtn.textContent = "重试下载";
        } finally {
          listener.then(stop => stop?.()).catch(() => {});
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
        if (foot.querySelector('[data-k="go"]') !== go || $("#modal-overlay").hidden) return;
        if (ok) closeModal();
        else if (samePackage(loadReady(), ready)) {
          go.disabled = false;
          go.textContent = "重试安装";
        } else {
          go.disabled = false;
          go.textContent = "重新检查更新";
          go.onclick = () => { closeModal(); checkForUpdate(true); };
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
          <div class="sync-meta" style="margin-top:4px">留空 = 使用内置官方源（推荐）。同时核对两个官方入口，优先显示较新的版本。</div>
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
        checkForUpdate(true);   // 用户主动检查时反馈结果，包括离线或没有新版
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
