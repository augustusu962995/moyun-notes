/* 云同步：腾讯云 COS / 坚果云 WebDAV —— 设置界面 + 保存后自动上传 + 定时拉取 */
import { $, $$, esc, toast, uid, openModal, closeModal, fmtTime } from "./util.js";
import { S, markDirty, on } from "./store.js";
import * as api from "./api.js";
import { checkForUpdate, currentVersion, openUpdateSourceModal } from "./update.js";
import { createPairing, openPairing, packPairing, unpackPairing } from "./pairing.js";
import { renderAll } from "./ui.js";

let pushTimer = null;
let pulling = false;
/* 自动拉取防循环：10 秒内又需要拉取说明云端状态在快速变化，暂停自动拉取 60 秒，
   避免两台设备反复合并；拉取已改为原地应用，不再整页重载。 */
let autoPullPausedUntil = 0;
const LAST_AUTO_PULL = "inknote.lastAutoPullAt";
function canAutoPullNow() {
  const now = Date.now();
  if (now < autoPullPausedUntil) return false;
  try {
    const last = Number(sessionStorage.getItem(LAST_AUTO_PULL) || 0);
    if (last && now - last < 10000) {
      autoPullPausedUntil = now + 60000;
      try { sessionStorage.setItem(LAST_AUTO_PULL, String(now)); } catch {}
      return false;
    }
    sessionStorage.setItem(LAST_AUTO_PULL, String(now));
  } catch {}
  return true;
}
let autoRetryTimer = null;
function resetAutoPullGuard() {
  autoPullPausedUntil = 0;
  if (autoRetryTimer) { clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  try { sessionStorage.removeItem(LAST_AUTO_PULL); } catch {}
}

/** 状态变化太快时不再要求用户手动点「立即下载」：自动等冷却结束再拉取合并 */
function scheduleAutoPullRetry(delayMs) {
  if (autoRetryTimer) clearTimeout(autoRetryTimer);
  const wait = Math.max(1500, Math.min(65000, Math.round(delayMs || 0)));
  autoRetryTimer = setTimeout(() => {
    autoRetryTimer = null;
    autoPullPausedUntil = 0;
    try { sessionStorage.removeItem(LAST_AUTO_PULL); } catch {}
    pullCheck().catch(() => {});
  }, wait);
}

function deferAutoPull() {
  const wait = Math.max(2000, (autoPullPausedUntil || 0) - Date.now() + 400);
  syncUi("stale", "等待自动同步", "云端变化较快，稍后会自动重试并合并（无需手动操作）");
  scheduleAutoPullRetry(wait);
}
// 启动门闩：首次同步核对完成前，禁止保存触发的自动上传。
// 防止开机瞬间任何保存动作（如切页更新 updated）抢在拉取前把本地旧数据推上云。
// 用 sessionStorage 持久化：applyPull 会 reload，重载后仍需保持「已核对」状态，
// 这样重载时的 saveNow → saved → pushSoon 才能把合并后的内容推上云。
const BOOT_KEY = "inknote.bootPullDone";
let bootPullDone = sessionStorage.getItem(BOOT_KEY) === "1";
function openBootGate() {
  bootPullDone = true;
  try { sessionStorage.setItem(BOOT_KEY, "1"); } catch {}
}

function cfg() {
  const p = S.db?.prefs;
  if (!p) return null;
  p.sync ||= {
    enabled: false,
    provider: "webdav", // webdav（坚果云，零门槛）| cos（腾讯云，高级）
    // 腾讯云 COS
    bucket: "",
    region: "ap-guangzhou",
    id: "",
    key: "",
    // 坚果云 / WebDAV
    davUrl: "https://dav.jianguoyun.com/dav/",
    davUser: "",
    davKey: "",
    rev: 0,
    device: uid("dev"),
    lastPush: 0,
    // 端到端加密（可选）：e2eeOn=true 时同步载荷/附件在本机加密后再上传，云端只存密文。
    // e2eePass 是同步密码（属于敏感凭据，由 Rust secrets 模块存入系统凭据库，不落明文 JSON）。
    e2eeOn: false,
    e2eePass: "",
    // 上次成功同步后，云端主数据的内容指纹（Rust 用脱敏后的内容算 SHA256）。
    // 跨设备一致可比，用作乐观锁基线：云端当前 hash 与它不符 = 别的设备改过云端。
    baseHash: "",
  };
  const s = p.sync;
  s.provider ||= "cos"; // 旧配置无 provider，按 COS 处理
  s.davUrl ||= "https://dav.jianguoyun.com/dav/";
  return s;
}

function isWebdav() {
  return cfg()?.provider === "webdav";
}

function providerName() {
  return isWebdav() ? "坚果云 WebDAV" : "腾讯云 COS";
}

function apiCfg() {
  const s = cfg();
  if (!s) return null;
  // 勾了端到端加密却没填同步密码：返回 null（拒绝发起任何同步，绝不用明文把密文顶掉）
  if (s.e2eeOn && !s.e2eePass) return null;
  const passphrase = s.e2eeOn ? s.e2eePass : "";
  if (s.provider === "webdav") {
    const url = (s.davUrl || "").trim() || "https://dav.jianguoyun.com/dav/";
    if (!url || !s.davUser || !s.davKey) return null;
    return { url, user: s.davUser.trim(), key: s.davKey, passphrase };
  }
  if (!s.bucket || !s.region || !s.id || !s.key) return null;
  return { bucket: s.bucket, region: s.region, id: s.id, key: s.key, passphrase };
}

/* 按当前 provider 分派到对应后端；两者返回结构完全一致 */
function cloudTest(c) { return isWebdav() ? api.webdavTest(c) : api.cosTest(c); }
function cloudCheck(c) { return isWebdav() ? api.webdavCheck(c) : api.cosCheck(c); }
function cloudPush(dir, c, device, rev, since, baseHash) {
  return isWebdav()
    ? api.webdavPush(dir, c, device, rev, since, baseHash)
    : api.cosPush(dir, c, device, rev, since, baseHash);
}
function cloudPull(dir, c, rev, assets, updatedAt) {
  return isWebdav() ? api.webdavPull(dir, c, rev, assets, updatedAt) : api.cosPull(dir, c, rev, assets, updatedAt);
}

function needMsg() {
  const s = cfg();
  if (s?.e2eeOn && !s.e2eePass) return "已勾选端到端加密，请填写同步密码（或取消勾选恢复明文同步）";
  return isWebdav()
    ? "请先填写 WebDAV 地址、账号和应用密码"
    : "请先填写 Bucket、地域、SecretId 和 SecretKey";
}

/* 只落盘同步元数据（rev/lastPush），不发 saved 事件。
   否则 saved → pushSoon → pushNow → markDirty 会形成每 4 秒一次的上传死循环。 */
async function saveSyncMeta() {
  try {
    await api.saveDb(JSON.stringify(S.db));
    S.lastSaved = Date.now();
  } catch {}
}

/* 拉取后把合并结果写盘，并**原地替换内存 S.db + 重绘界面**（不再整页 reload）。
   以前用 location.reload()：一是每次云端变化都会闪一下启动屏，二是两台设备 prefs
   不同会造成拉取→重载→再推的循环；原地应用后待机时不再闪屏，也不打断输入。 */
export async function applyPull(rev, hash, text, pushAfter = false, manual = false) {
  const savedCfg = JSON.stringify(cfg());
  // AI 接口配置（含 API Key）是本机私有、上云时被脱敏剔除，
  // 拉取后必须从内存里的本机配置恢复，否则会被云端数据覆盖丢失。
  const savedAi = S.db?.prefs?.ai ? JSON.stringify(S.db.prefs.ai) : null;
  const raw = await api.loadDb();
  const db = JSON.parse(raw);
  const sc = JSON.parse(savedCfg);
  // 主题包 / 模板包是本机导入的设置：云端还没有时用本机这份兜底，避免拉取后刚导入的主题/模板丢失
  const localPacks = {
    themeLibrary: S.db?.prefs?.themeLibrary?.length ? JSON.parse(JSON.stringify(S.db.prefs.themeLibrary)) : null,
    customThemeId: S.db?.prefs?.customThemeId || "",
    customTemplates: S.db?.prefs?.customTemplates?.length ? JSON.parse(JSON.stringify(S.db.prefs.customTemplates)) : null,
  };
  sc.rev = rev;
  sc.basePages = countPages(db);
  // 记下云端当前内容指纹作为下次上传的乐观锁基线。
  // 合并后的本地内容可能与云端不同，但基线必须对齐「云端当前是什么」，
  // 这样下次上传前比对能识别这期间有没有别的设备改过云端。
  if (hash) sc.baseHash = hash;
  db.prefs ||= {};
  db.prefs.sync = sc;
  if (savedAi) db.prefs.ai = JSON.parse(savedAi);
  if (!Array.isArray(db.prefs.themeLibrary) || !db.prefs.themeLibrary.length) {
    if (localPacks.themeLibrary) db.prefs.themeLibrary = localPacks.themeLibrary;
  }
  if (!db.prefs.customThemeId && localPacks.customThemeId) db.prefs.customThemeId = localPacks.customThemeId;
  if (!Array.isArray(db.prefs.customTemplates) || !db.prefs.customTemplates.length) {
    if (localPacks.customTemplates) db.prefs.customTemplates = localPacks.customTemplates;
  }
  await api.saveDb(JSON.stringify(db));
  S.db = db;
  S.lastSaved = Date.now();
  openBootGate();
  const detail = text.replace(/[，。]正在刷新…$/, "");
  try { syncUi(pushAfter ? "syncing" : "ok", pushAfter ? "正在上传…" : "已同步", detail); } catch {}
  // 自动同步仅更新状态区，手动操作仍有即时反馈。
  if (manual) toast("笔记已同步", "ok");
  // 用户正在打字时不抢焦点重绘画布，等离开编辑区后再刷新；数据已更新到内存和磁盘，不会丢
  const refresh = () => { try { renderAll(); } catch {} };
  if (document.activeElement?.isContentEditable) {
    document.addEventListener("focusout", refresh, { once: true });
  } else {
    refresh();
  }
  if (pushAfter) setTimeout(() => { pushNow().catch(() => {}); }, 900);
}

/* ---------- 同步安全闸：只在必要时拦截，不拿体积误伤正常瘦身 ---------- */

export function countPages(db = S.db) {
  return Object.keys(db?.pages || {}).length;
}

/** 仅旧版无内容哈希的云端清单才用「数据明显偏少」判断；
 *  v1.3.64 图片资产化后主数据从 4.6MB 合理缩到 679KB，新清单有 hash 时不再按体积拦。 */
export function legacySizeBehind(localLen, remoteBytes, remoteHash) {
  return !remoteHash && remoteBytes > 0 && localLen > 0 && localLen * 1.6 < remoteBytes;
}

/** 本地页面数少于上次同步的一半：视为数据可能丢失，拒绝覆盖云端 */
export function pagesDropped(localPages, basePages) {
  return !!(basePages && localPages * 2 < basePages);
}

/* ---------- 保存后自动上传 ---------- */

export function pushSoon() {
  const s = cfg();
  if (!s?.enabled || !apiCfg()) return;
  // 首次启动核对未完成：先不上传，由 pullCheck 完成后补推。
  // 否则开机时的保存会把本地数据抢先推上云，覆盖别的设备刚上传的内容。
  if (!bootPullDone) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => pushNow().catch(() => {}), 3500);
}

export async function pushNow() {
  const s = cfg();
  const c = apiCfg();
  if (!s.enabled || !c) return false;
  syncUi("syncing", "同步中…", "正在检查云端并上传本次修改");
  try {
    // 安全闸（内容哈希乐观锁）：云端当前内容指纹 != 本地上次同步的基线，
    // 说明这期间别的设备改过云端——直接覆盖会丢对方数据，必须先合并拉取。
    // 彻底弃用「remote.rev > 本地 rev」判断：rev 是每台设备各自 +1 的计数器，
    // 两台设备数字不可比（公司的 rev 可能数值更高但内容更旧），正是覆盖的根因。
    const remote = await cloudCheck(c);
    const localLen = new Blob([JSON.stringify(S.db)]).size;
    const localPages = countPages(S.db);
    const lostPages = pagesDropped(localPages, s.basePages);
    const contentBehind = legacySizeBehind(localLen, remote?.dbBytes, remote?.hash);
    const cloudChanged = !!(remote?.hash && s.baseHash && remote.hash !== s.baseHash);
    if (cloudChanged) {
      if (!canAutoPullNow()) {
        deferAutoPull();
        return false;
      }
      syncUi("syncing", "同步中…", `云端已被其它设备更新（指纹 ${remote.hash.slice(0, 10)}），正在合并后再上传`);
      setStatus(`云端已被其它设备更新（指纹 ${remote.hash.slice(0, 10)}），正在合并后再上传…`);
      try {
        const r = await cloudPull(S.ws.dir, c, remote.rev, remote.assets || [], remote.updatedAt || 0);
        await applyPull(r.rev, r.hash || remote.hash, "已合并云端新内容，正在重新上传…", true);
        return true; // applyPull 会 reload，重载后的保存流程会再推合并后的数据
      } catch (e) {
        syncUi("error", "合并云端失败", `已暂停上传以免覆盖云端内容：${e}`, "open", true);
        return false;
      }
    }
    if (lostPages || contentBehind) {
      // 不再弹横幅让用户手动下载：自动拉取云端并合并（两端内容都保留），合并完自动刷新后重新上传
      if (!canAutoPullNow()) { deferAutoPull(); return false; }
      const why = lostPages
        ? `本机页面（${localPages} 篇）少于上次同步（${s.basePages} 篇）`
        : "云端还是旧格式数据";
      syncUi("syncing", "正在自动合并…", `检测到${why}，自动下载云端并合并（两边内容都会保留）`);
      setStatus(`检测到${why}，正在自动合并…`);
      try {
        const r = await cloudPull(S.ws.dir, c, remote.rev, remote.assets || [], remote.updatedAt || 0);
        await applyPull(r.rev, r.hash || remote.hash, "已自动合并云端内容，正在刷新…");
        return true;
      } catch (e) {
        syncUi("error", "自动合并失败", `下载云端内容失败：${e}；稍后会自动重试。`, "open", true);
        return false;
      }
    }
    if (!S.db?.notebooks?.length) {
      syncUi("warn", "本地没有笔记", "本地还没有笔记，请先「立即下载」取回云端内容，避免上传空数据。", "pull", true);
      return false;
    }
    // 把基线传给 Rust 做服务端乐观锁：若上传前云端 hash 又变了，Rust 会拒绝覆盖。
    const r = await cloudPush(S.ws.dir, c, s.device, s.rev || 0, s.lastPush || 0, s.baseHash || "");
    s.rev = r.rev;
    s.lastPush = Date.now();
    s.baseHash = r.hash; // 推成功，基线前移到本次内容
    s.basePages = countPages(S.db);
    await saveSyncMeta();
    setStatus(`已上传 rev ${r.rev}`);
    syncUi("ok", "已同步", `已上传本次修改到云端 · rev ${r.rev}${fmtTime(s.lastPush) ? " · " + fmtTime(s.lastPush) : ""}`);
    return true;
  } catch (e) {
    syncUi("error", "上传失败", `本次修改没有传到云端：${e}`, "open", true);
    return false;
  }
}

/* ---------- 定时拉取 ---------- */

async function pullCheck() {
  const s = cfg();
  const c = apiCfg();
  if (!s?.enabled || !c || pulling) return;
  try {
    const m = await cloudCheck(c);
    if (!m) {
      // 云端还没有数据，无内容可核对——开放门闩让本机首次上传
      openBootGate();
      syncUi("ok", "已同步", "云端还没有数据；本机修改后会自动上传");
      return;
    }
    // 内容指纹判定：云端 hash 与本地基线不同 = 云端内容变了（别的设备推的），
    // 必须拉取合并。旧 manifest 没有 hash 时回退到「体积明显偏少」+ rev 判断；
    // 新 manifest 有 hash 时体积不再参与判定（图片资产化后主数据变小是正常状态）。
    let localLen = 0;
    if (m.dbBytes > 0) {
      try { localLen = new Blob([await api.loadDb()]).size; } catch {}
    }
    const contentBehind = pagesDropped(countPages(S.db), s.basePages) || legacySizeBehind(localLen, m.dbBytes, m.hash);
    // 首次升级：本机还没有 baseHash，但云端已有指纹 → 拉取一次合并，建立基线。
    // 这样能补回本机缺失的云端页，且不会误覆盖（合并保两端内容）。
    const firstHashSync = !!(m.hash && !s.baseHash);
    const cloudChanged = !!(m.hash && s.baseHash && m.hash !== s.baseHash);
    const legacyBehind = !m.hash && m.rev > (s.rev || 0); // 兼容旧 manifest
    if (firstHashSync || cloudChanged || contentBehind || legacyBehind) {
      if (m.device === s.device && !cloudChanged && !contentBehind && !firstHashSync) {
        // 自己刚推的回声（旧 manifest 无指纹时用 device 兜底），只对齐版本号和基线
        s.rev = m.rev;
        if (m.hash) s.baseHash = m.hash;
        await saveSyncMeta();
        openBootGate();
        syncUi("ok", "已同步", `云端无新改动 · 核对于 ${fmtTime(Date.now())}`);
        return;
      }
      if (!canAutoPullNow()) {
        // 刚因拉取重载过又判定要拉取：短暂冷却防止无限刷新/打断更新安装；
        // 冷却结束自动重试合并，不需要用户手动点「立即下载」，也不弹警告横幅。
        deferAutoPull();
        openBootGate();
        return;
      }
      pulling = true;
      syncUi("syncing", "正在拉取…", "发现云端有其它设备的新内容，正在下载并合并（两边内容都会保留）");
      try {
        const r = await cloudPull(S.ws.dir, c, m.rev, m.assets || [], m.updatedAt || 0);
        await applyPull(r.rev, r.hash || m.hash, `已从云端拉取新版本（rev ${r.rev}，${r.assets} 个新附件），正在刷新…`);
      } catch (e) {
        syncUi("error", "拉取失败", `从云端下载失败：${e}。稍后会自动重试，也可点「打开云同步」查看。`, "open", true);
        openBootGate(); // 拉取失败也放行，避免永久卡住上传；上传仍有服务端乐观锁兜底
      } finally {
        pulling = false;
      }
    } else {
      // 内容一致：静默对齐 rev / 基线（防止本地基线漂移）
      // 旧格式云端清单（体积远大于本机已资产化的主数据）但指纹仍与基线一致：
      // 本机内容已合理瘦身，主动推一次把云端也升级成新格式，避免以后每次启动误判。
      const sizeShrunk = !!m.hash && m.dbBytes > 0 && localLen > 0 && localLen * 1.6 < m.dbBytes && m.hash === (s.baseHash || "");
      const curPages = countPages(S.db);
      if (m.hash && s.baseHash !== m.hash) {
        s.baseHash = m.hash;
        await saveSyncMeta();
      } else if (m.rev !== (s.rev || 0)) {
        s.rev = m.rev;
        await saveSyncMeta();
      }
      if (curPages && s.basePages !== curPages) {
        s.basePages = curPages;
        await saveSyncMeta();
      }
      openBootGate();
      syncUi("ok", "已同步", sizeShrunk ? "云端是旧格式数据；正在上传整理后的精简数据…" : `云端无新改动 · 核对于 ${fmtTime(Date.now())}`);
      if (sizeShrunk) setTimeout(() => { pushNow().catch(() => {}); }, 350);
    }
  } catch (e) {
    openBootGate(); // 网络异常不永久阻塞上传
    // 离线/网络抖动只在顶部胶囊提示"暂时连不上"，不弹横幅打扰写作
    if (!cfg()?.enabled) return;
    if (syncUiState.kind !== "warn" && syncUiState.kind !== "error") {
      syncUi("stale", "暂时连不上云端", `稍后会自动重试（${e?.message || e || "网络异常"}）`);
    }
  }
}

/* ---------- 设置界面 ---------- */

function setStatus(text, bad = false) {
  const el = $("#sync-status");
  if (el) {
    el.textContent = text;
    el.style.color = bad ? "var(--md-error, #b3261e)" : "var(--md-on-surface-variant)";
  }
}

/* ---------- 全局同步状态（借鉴 OneNote / Notion / 语雀：状态常驻顶部，不盖正文） ----------
   kind: off 未开启 | syncing 同步中 | ok 已同步 | stale 暂时连不上（胶囊提示，不打扰）
         warn 需要注意（顶部横幅 + 操作按钮）| error 失败（顶部横幅，高对比） */
const syncUiState = { kind: "off", label: "未开启同步", detail: "", action: "" };
let syncUiBound = false;
let syncBannerDismissedKey = "";
const syncUiKey = () => `${syncUiState.kind}|${syncUiState.label}|${syncUiState.detail}`;

function runSyncUiAction(action) {
  if (action === "pull") {
    openSyncModal();
    // 弹层打开后直接触发「立即下载」按钮，少点一次
    setTimeout(() => { try { document.querySelector('#modal-overlay [data-k="pull"]')?.click(); } catch {} }, 120);
  } else {
    openSyncModal();
  }
}

function renderSyncUi() {
  const st = syncUiState;
  const tip = st.detail ? ` · ${st.detail}` : "";
  const chip = document.querySelector("#btn-sync-state");
  if (chip) {
    chip.dataset.state = st.kind;
    chip.title = `云同步：${st.label}${tip}（点击查看）`;
    chip.setAttribute("aria-label", `云同步状态：${st.label}`);
    const lb = chip.querySelector(".tb-sync-label");
    if (lb) lb.textContent = st.label;
  }
  const mBtn = document.querySelector("#m-sync");
  if (mBtn) {
    mBtn.dataset.state = st.kind;
    mBtn.title = `云同步：${st.label}${tip}`;
  }
  const dot = document.querySelector("#m-sync-dot");
  if (dot) {
    dot.hidden = st.kind === "off" || st.kind === "ok";
    dot.dataset.kind = st.kind;
  }
  const banner = document.querySelector("#sync-banner");
  if (banner) {
    const need = st.kind === "warn" || st.kind === "error";
    const hidden = !need || syncBannerDismissedKey === syncUiKey();
    banner.hidden = hidden;
    if (need) {
      banner.dataset.kind = st.kind;
      const title = banner.querySelector("#sync-banner-title");
      const detail = banner.querySelector("#sync-banner-detail");
      if (title) title.textContent = st.label;
      if (detail) detail.textContent = st.detail;
      const act = banner.querySelector("#sync-banner-action");
      if (act) {
        act.hidden = !st.action;
        act.textContent = st.action === "pull" ? "立即下载" : "打开云同步";
      }
    }
  }
}

function bindSyncUi() {
  if (syncUiBound) return;
  syncUiBound = true;
  document.querySelector("#btn-sync-state")?.addEventListener("click", () => {
    if (syncUiState.kind === "warn" || syncUiState.kind === "error") runSyncUiAction(syncUiState.action);
    else openSyncModal();
  });
  document.querySelector("#sync-banner-action")?.addEventListener("click", () => runSyncUiAction(syncUiState.action));
  document.querySelector("#sync-banner-close")?.addEventListener("click", () => {
    syncBannerDismissedKey = syncUiKey();
    renderSyncUi();
  });
}

/** 更新全局同步状态（顶部胶囊 + 必要时的顶部横幅）；同时把长文案写进设置弹层底部状态行 */
export function syncUi(kind, label, detail = "", action = "", modalBad = false) {
  bindSyncUi();
  const changed = kind !== syncUiState.kind || label !== syncUiState.label || detail !== syncUiState.detail || action !== syncUiState.action;
  syncUiState.kind = kind;
  syncUiState.label = label;
  syncUiState.detail = detail;
  syncUiState.action = action || "";
  // 恢复正常后清掉旧横幅的"已关闭"记忆，下次再出问题会重新显示
  if (kind !== "warn" && kind !== "error") syncBannerDismissedKey = "";
  if (changed || syncUiBound) renderSyncUi();
  if (detail || label) setStatus(detail ? `${label}：${detail}` : label, !!modalBad);
  return changed;
}

export function openSyncModal() {
  const s = cfg();
  const webdav = s.provider === "webdav";
  openModal({
    title: "云同步设置",
    wide: true,
    body: `
      <div class="sync-form">
        <div class="sync-hero">
          <div class="sync-hero-main">
            <div class="sync-hero-title">多设备同步</div>
            <p class="sync-tip">笔记默认只存在本机，不开同步不会上传。开启后保存约 3 秒自动上传，其他设备每分钟拉取一次；两边都改过会逐页合并，不会整份覆盖。SecretKey / 应用密码保存在系统凭据库，不写进笔记文件，也不会上传。</p>
          </div>
          <div class="sync-hero-state" id="sync-hero-state"></div>
        </div>

        <div class="sync-quick">
          <button type="button" class="sync-big" data-k="quick-pair">
            <span class="sync-big-no">1</span>
            <span class="sync-big-main"><b>和另一台设备配对</b><small>一台设备已配置好同步时：生成一段配对文本，另一台设备粘贴导入即可。</small></span>
          </button>
          <button type="button" class="sync-big" data-k="quick-cloud">
            <span class="sync-big-no">2</span>
            <span class="sync-big-main"><b>连接云端</b><small>第一次使用：坚果云 WebDAV（推荐）或腾讯云 COS，参数在「高级设置」里填写。</small></span>
          </button>
        </div>

        <section id="sync-pair-box" class="sync-pair-box" hidden>
          <div class="sync-sec-title">和另一台设备配对</div>
          <p class="sync-tip">配对文本包含配对码和加密后的云端配置，在新设备粘贴一次即可导入；导入后会与云端逐页合并，不会覆盖已有笔记。配对码也可以单独告诉对方。</p>
          <div class="sync-pair-grid">
            <div class="sync-pair-col">
              <div class="sync-sub">旧设备（已配置同步）：生成</div>
              <div class="sync-row">
                <button class="btn primary" data-k="pair-gen">生成配对文本</button>
                <button class="btn" data-k="pair-copy" disabled>复制配对文本</button>
              </div>
              <div id="pair-out-box" hidden>
                <label>配对码（可与配对文本分开发送）<input id="pair-code-out" readonly></label>
                <label>配对文本（复制整段到另一台设备）<textarea id="pair-all-out" rows="3" readonly></textarea></label>
              </div>
            </div>
            <div class="sync-pair-col">
              <div class="sync-sub">新设备：粘贴导入</div>
              <label>粘贴配对文本<textarea id="pair-all-in" rows="3" placeholder="粘贴以 INKPAIR2. 开头的一整段配对文本"></textarea></label>
              <div class="sync-row"><button class="btn primary" data-k="pair-import">导入并连接</button></div>
              <details class="sync-pair-legacy">
                <summary>手动输入配对码与配对串（旧方式）</summary>
                <label>配对码<input id="pair-code-in" placeholder="XXXXX-XXXXX" autocomplete="off"></label>
                <label>配对串<textarea id="pair-blob-in" rows="2" placeholder="粘贴以 INKPAIR1. 开头的配对串"></textarea></label>
                <textarea id="pair-blob-out" hidden readonly tabindex="-1" aria-hidden="true"></textarea>
              </details>
            </div>
          </div>
        </section>

        <details id="sync-advanced" class="sync-advanced">
          <summary>高级设置：云端参数 / 测试连接 / 端到端加密 / 同步诊断</summary>
          <div class="sync-adv-body">
        <div class="sync-provider-pick">
          <span class="spp-label">同步方式</span>
          <div class="spp-tabs">
            <button type="button" class="spp-tab ${webdav ? "is-on" : ""}" data-provider="webdav">坚果云 WebDAV（推荐）</button>
            <button type="button" class="spp-tab ${webdav ? "" : "is-on"}" data-provider="cos">腾讯云 COS（高级）</button>
          </div>
        </div>
        <div id="sync-fields-cos" ${webdav ? "hidden" : ""}>
          <label>Bucket 名称（例如 my-notes-1250000000）<input id="sync-bucket" value="${esc(s.bucket)}" placeholder="bucket-125xxxxxx"></label>
          <label>地域（Region）<input id="sync-region" value="${esc(s.region)}" placeholder="ap-guangzhou"></label>
          <label>SecretId<input id="sync-id" value="${esc(s.id)}" placeholder="AKIDxxxxxxxx"></label>
          <label>SecretKey <em class="key-badge" data-key-badge="key">${s.key ? "已保存到系统凭据库" : "未设置"}</em>
            <span class="key-row"><input id="sync-key" type="password" value="" autocomplete="off" placeholder="${s.key ? "已保存，留空不修改" : "请粘贴 SecretKey"}">${s.key ? '<button type="button" class="key-clear" data-sync-clear="key">清除</button>' : ""}</span></label>
        </div>
        <div id="sync-fields-webdav" ${webdav ? "" : "hidden"}>
          <ol class="sync-steps">
            <li><b>登录坚果云网页版</b> → 右上角账号 → <b>安全选项</b> → <b>第三方应用管理</b> → 添加应用（名字随便，如「墨云笔记」）</li>
            <li>复制生成的那串<b>应用密码</b>（不是登录密码）；WebDAV 地址已自动填好 <code>https://dav.jianguoyun.com/dav/</code></li>
            <li>下面填<b>邮箱 + 应用密码</b> → 点「测试连接」→ 勾选「开启自动同步」并保存</li>
          </ol>
          <p class="sync-tip">其它标准 WebDAV 服务（Nextcloud 等）也可以，只需改地址。另一台设备不用重复填：用弹窗上方的「和另一台设备配对」，生成配对文本带过去即可。</p>
          <label>WebDAV 地址<input id="sync-dav-url" value="${esc(s.davUrl)}" placeholder="https://dav.jianguoyun.com/dav/"></label>
          <label>账号（邮箱）<input id="sync-dav-user" value="${esc(s.davUser)}" placeholder="you@example.com"></label>
          <label>应用密码 <em class="key-badge" data-key-badge="davKey">${s.davKey ? "已保存到系统凭据库" : "未设置"}</em>
            <span class="key-row"><input id="sync-dav-key" type="password" value="" autocomplete="off" placeholder="${s.davKey ? "已保存，留空不修改" : "请粘贴应用密码"}">${s.davKey ? '<button type="button" class="key-clear" data-sync-clear="davKey">清除</button>' : ""}</span></label>
        </div>
        <div class="sync-row">
          <button class="btn" data-k="test">测试连接</button>
          <button class="btn" data-k="doctor">同步体检</button>
          <button class="btn" data-k="checkupd">检查更新</button>
          <button class="btn" data-k="now">立即上传</button>
          <button class="btn" data-k="pull">立即下载</button>
          <label class="sync-enable"><input type="checkbox" id="sync-enabled" ${s.enabled ? "checked" : ""}> 开启自动同步</label>
        </div>
        <details class="sync-e2ee" ${s.e2eeOn ? "open" : ""}>
          <summary>🔒 端到端加密（高级）：云端只存密文，服务商也看不到笔记内容</summary>
          <label class="sync-enable" style="margin:8px 0"><input type="checkbox" id="e2ee-on" ${s.e2eeOn ? "checked" : ""}> 启用端到端加密（AES-256-GCM，密钥由同步密码经 Argon2id 派生）</label>
          <label>同步密码 <em class="key-badge" data-key-badge="e2eePass">${s.e2eePass ? "已保存到系统凭据库" : "未设置"}</em>
            <span class="key-row"><input id="sync-e2ee-pass" type="password" value="" autocomplete="off" placeholder="${s.e2eePass ? "已保存，留空不修改" : "设置一个只有你知道的同步密码（建议 10 位以上）"}">${s.e2eePass ? '<button type="button" class="key-clear" data-sync-clear="e2eePass">清除</button>' : ""}</span></label>
          <p class="sync-tip">启用后：笔记与附件在上传前于本机加密，云端只看到密文与少量元数据（大小/时间/设备名/密文哈希）。<b>⚠️ 启用前必须先把所有设备（办公室电脑、手机）升级到本版本</b>，旧版本无法解密加密云端；<b>忘记同步密码将无法恢复云端数据</b>。勾选并填好密码后点「立即上传」生效（若云端已有明文数据，需先同步到「本机与云端一致」状态才会切换）。</p>
        </details>
        <div id="sync-status"></div>
        <div id="sync-doctor" class="sync-doctor" hidden></div>
        <div class="sync-compare" id="sync-compare">正在比对本地与云端…</div>
        <p class="sync-tip">怎么判断哪边最新：同步比较的是<b>内容指纹</b>（对数据算的 SHA-256），不是设备时钟或版本号。云端指纹和自己上次同步记录的基线一致 = 云端没被别的设备改过；不一致 = 云端有别的设备的新改动，启动时会自动先下载并逐页合并（双方内容都保留），再上传合并结果。上传前也会再核对一次，防止旧数据覆盖云端新内容。</p>
        <div class="sync-meta" id="sync-ver">正在获取版本…</div>
        <div class="sync-meta">本地数据 rev ${s.rev || 0} · 设备 ${esc(s.device)} · ${s.lastPush ? `上次上传 ${fmtTime(s.lastPush)}` : "从未上传"}</div>
        <details class="sync-help">
          <summary>📖 云同步说明书：坚果云 / 腾讯云桶怎么开通、大概花多少钱</summary>
          <p class="sync-tip">笔记默认只存在你的设备上，不开同步就不会上传任何笔记。云端只占一个 <code>inknote/</code> 目录；两端用内容指纹核对，不会用旧数据盖掉新数据。</p>
          <ol class="sync-steps">
            <li><b>坚果云（推荐，轻量使用免费）</b>：网页版 → 账号 → 安全选项 → 第三方应用管理 → 添加应用，生成<b>应用密码</b>（不是登录密码）；回到本弹窗选「坚果云 WebDAV」，填邮箱 + 应用密码 → 测试连接 → 勾选自动同步。免费版每月上传 1 GB、下载 3 GB；专业版约 199.90 元/年（30 GB、流量不限，以官网为准）。</li>
            <li><b>腾讯云 COS（附件多、按量付费）</b>：控制台建<b>私有读写</b>标准存储桶 → 访问管理建仅「编程访问」的子用户，只授予 <code>inknote/*</code> 的 <code>GetObject</code>/<code>PutObject</code> 权限（勿用主账号密钥、勿开公有读）→ 本弹窗选「腾讯云 COS」，填 Bucket、地域、SecretId、SecretKey。标准存储 0.118 元/GB/月、外网下行 0.5 元/GB、读写请求各 0.01 元/万次；个人新用户送 50 GB 标准存储 6 个月（仅抵存储，流量与请求另计），普通轻量使用通常 1 元/月以内，以官网实时价格为准。</li>
          </ol>
          <p class="sync-tip">建议开启「端到端加密」并单独记牢同步密码（忘记无法恢复云端）；换设备用配对码，密钥不随笔记上云。完整步骤、费用估算与排错见说明书。</p>
          <div class="sync-row"><button class="btn" data-k="help">打开完整云同步说明书</button></div>
        </details>
          </div>
        </details>
      </div>`,
    foot: `<button class="btn" data-k="cancel">关闭</button>`,
    onMount: (body, foot) => {
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      currentVersion().then((v) => {
        const el = body.querySelector("#sync-ver");
        if (el) el.textContent = `墨云笔记 v${v}`;
      });

      let provider = webdav ? "webdav" : "cos";
      function toggleFields() {
        const w = provider === "webdav";
        body.querySelector("#sync-fields-cos").hidden = w;
        body.querySelector("#sync-fields-webdav").hidden = !w;
        body.querySelectorAll(".spp-tab").forEach((t) => t.classList.toggle("is-on", t.dataset.provider === provider));
      }
      body.querySelectorAll(".spp-tab").forEach((t) => {
        t.onclick = () => { provider = t.dataset.provider; toggleFields(); };
      });
      toggleFields();

      // 密钥留空 = 不修改已保存的密钥；这里提供显式「清除」按钮（清掉后下次保存会同步删除系统凭据库条目）
      body.querySelectorAll("[data-sync-clear]").forEach((btn) => {
        btn.onclick = () => {
          const f = btn.dataset.syncClear;
          s[f] = "";
          const sel = f === "key" ? "#sync-key" : f === "davKey" ? "#sync-dav-key" : "#sync-e2ee-pass";
          const ph = f === "key" ? "请粘贴 SecretKey" : f === "davKey" ? "请粘贴应用密码" : "设置一个只有你知道的同步密码（建议 10 位以上）";
          const inp = body.querySelector(sel);
          if (inp) { inp.value = ""; inp.placeholder = ph; }
          btn.remove();
          const badge = btn.closest("label")?.querySelector(".key-badge");
          if (badge) badge.textContent = "未设置";
          saveSyncMeta();
        };
      });

      const advBox = body.querySelector("#sync-advanced");
      const pairBox = body.querySelector("#sync-pair-box");
      function refreshHero() {
        const el = body.querySelector("#sync-hero-state");
        if (!el) return;
        const cur = cfg();
        const on = !!(cur?.enabled && apiCfg());
        const pn = cur?.provider === "webdav" ? "坚果云 WebDAV" : "腾讯云 COS";
        el.innerHTML = on
          ? `<span class="sync-state is-on">已开启自动同步</span><span class="sync-state-sub">${esc(pn)}${cur.lastPush ? " · 上次上传 " + esc(fmtTime(cur.lastPush)) : ""}</span>`
          : `<span class="sync-state">未开启同步</span><span class="sync-state-sub">按下面两步设置即可</span>`;
      }
      refreshHero();
      body.querySelector('[data-k="quick-pair"]').onclick = () => {
        pairBox.hidden = false;
        pairBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
        if (!apiCfg()) setStatus("先在「高级设置」里填好云端参数并测试连接，再生成配对文本", true);
      };
      body.querySelector('[data-k="quick-cloud"]').onclick = () => {
        advBox.open = true;
        pairBox.hidden = true;
        advBox.scrollIntoView({ block: "nearest", behavior: "smooth" });
        setTimeout(() => { body.querySelector(provider === "webdav" ? "#sync-dav-user" : "#sync-bucket")?.focus(); }, 160);
      };

      /* ---- 同步体检：逐项检查并用大白话给出建议 ---- */
      const docBox = body.querySelector("#sync-doctor");
      async function runDoctor() {
        saveForm(s);
        docBox.hidden = false;
        const rows = [];
        const add = (state, title, text, hint = "") => rows.push(
          `<div class="sync-doc-row ${state === true ? "ok" : state === false ? "bad" : "wait"}"><span class="sync-doc-dot">${state === true ? "✓" : state === false ? "✗" : "…"}</span><b>${title}</b><span>${esc(text)}${hint ? `<small>${esc(hint)}</small>` : ""}</span></div>`
        );
        const missing = [];
        if (provider === "webdav") {
          if (!s.davUrl) missing.push("WebDAV 地址");
          if (!s.davUser) missing.push("账号（邮箱）");
          if (!s.davKey) missing.push("应用密码");
        } else {
          if (!s.bucket) missing.push("Bucket");
          if (!s.region) missing.push("地域");
          if (!s.id) missing.push("SecretId");
          if (!s.key) missing.push("SecretKey");
        }
        if (s.e2eeOn && !s.e2eePass) missing.push("同步密码（已勾选端到端加密）");
        add(missing.length === 0, "配置完整性", missing.length ? `还缺：${missing.join("、")}` : `必填项齐全${s.e2eeOn ? " · 已启用端到端加密" : ""}`);
        let connOk = false;
        if (missing.length === 0) {
          add(null, "连接测试", "正在连接…");
          docBox.innerHTML = rows.join("");
          try {
            const msg = await cloudTest(apiCfg());
            connOk = true;
            rows[1] = `<div class="sync-doc-row ok"><span class="sync-doc-dot">✓</span><b>连接测试</b><span>${esc(String(msg || "连接成功"))}</span></div>`;
          } catch (e) {
            rows[1] = `<div class="sync-doc-row bad"><span class="sync-doc-dot">✗</span><b>连接测试</b><span>${esc(String(e?.message || e))}<small>检查密钥与网络；坚果云要填「应用密码」而不是登录密码；腾讯云桶需设为私有读写</small></span></div>`;
          }
          docBox.innerHTML = rows.join("");
        } else {
          add(null, "连接测试", "缺配置，先补齐再测");
        }
        if (connOk) {
          try {
            const m = await cloudCheck(apiCfg());
            if (!m) add(true, "云端数据", "云端还没有笔记", "在本机点「立即上传」建立首次基准");
            else {
              const drift = !!(m.hash && s.baseHash && m.hash !== s.baseHash);
              const encNote = m.enc ? (s.e2eeOn ? "云端已端到端加密" : "⚠ 云端已加密，请勾选端到端加密并填同步密码") : (s.e2eeOn ? "本机已启用加密，点「立即上传」切换云端为密文" : "云端未加密");
              add(!(m.enc && !s.e2eeOn), "云端数据", `已有 rev ${m.rev} · 设备 ${m.device || "未知"} · 更新于 ${fmtTime(m.updatedAt || 0)} · ${m.enc ? "🔒 已加密" : "未加密"}`, `${encNote}${drift ? "；指纹与本机基线不一致：请先点「立即下载」合并（两边内容都会保留）" : "；与本机上次同步基线一致"}`);
            }
          } catch (e) { add(false, "云端数据", String(e?.message || e)); }
        } else add(null, "云端数据", "连接未通过，跳过");
        const nb = S.db?.notebooks?.length || 0;
        const pg = Object.keys(S.db?.pages || {}).length;
        add(nb > 0, "本机数据", `${nb} 个笔记本 · ${pg} 个页面`, nb ? "" : "本机没有笔记：可直接点「立即下载」取回云端笔记");
        add(!!s.enabled, "自动同步", s.enabled ? "已开启：保存后约 3 秒上传，每分钟核对云端" : "未开启：勾选「开启自动同步」后保存", s.lastPush ? `上次上传 ${fmtTime(s.lastPush)}` : "从未上传");
        docBox.innerHTML = rows.join("");
      }

      /* ---- 配对码：把同步凭据加密带到另一台设备 ---- */
      const pairOutBox = body.querySelector("#pair-out-box");
      let lastPairBlob = "";
      body.querySelector('[data-k="pair-gen"]').onclick = async () => {
        saveForm(s);
        if (!apiCfg()) { setStatus(needMsg(), true); return; }
        try {
          const pair = await createPairing({
            v: 1, provider,
            bucket: s.bucket || "", region: s.region || "", id: s.id || "", key: s.key || "",
            davUrl: s.davUrl || "", davUser: s.davUser || "", davKey: s.davKey || "",
            e2eeOn: !!s.e2eeOn, e2eePass: s.e2eeOn ? (s.e2eePass || "") : "",
          });
          const packed = packPairing(pair.code, pair.blob);
          lastPairBlob = packed;
          pairOutBox.hidden = false;
          body.querySelector("#pair-code-out").value = pair.code;
          body.querySelector("#pair-blob-out").value = pair.blob;
          body.querySelector("#pair-all-out").value = packed;
          body.querySelector('[data-k="pair-copy"]').disabled = false;
          setStatus("配对文本已生成：复制发到新设备，粘贴导入");
        } catch (e) { setStatus(`生成配对码失败：${e?.message || e}`, true); }
      };
      body.querySelector('[data-k="pair-copy"]').onclick = async () => {
        if (!lastPairBlob) return;
        try {
          await navigator.clipboard.writeText(lastPairBlob);
          setStatus("配对文本已复制");
        } catch {
          const ta = body.querySelector("#pair-all-out");
          ta.focus(); ta.select();
          try { document.execCommand("copy"); setStatus("配对文本已复制"); } catch { setStatus("复制失败，请手动全选复制", true); }
        }
      };
      body.querySelector('[data-k="pair-import"]').onclick = async () => {
        let code = body.querySelector("#pair-code-in").value.trim();
        let blob = body.querySelector("#pair-blob-in").value.trim();
        const allTxt = (body.querySelector("#pair-all-in").value || "").trim();
        if (allTxt) {
          try {
            const u = unpackPairing(allTxt);
            if (u.code) code = u.code;
            if (u.blob) blob = u.blob;
          } catch (e) { setStatus(String(e?.message || e), true); return; }
        }
        if (!code || !blob) { setStatus("请先粘贴配对文本（或展开下方手动输入配对码与配对串）", true); return; }
        try {
          const p = await openPairing(code, blob);
          if (!p || p.v !== 1) throw new Error("配对数据格式不对");
          provider = p.provider === "cos" ? "cos" : "webdav";
          body.querySelector("#sync-bucket").value = p.bucket || "";
          body.querySelector("#sync-region").value = p.region || "";
          body.querySelector("#sync-id").value = p.id || "";
          body.querySelector("#sync-key").value = p.key || "";
          body.querySelector("#sync-dav-url").value = p.davUrl || "";
          body.querySelector("#sync-dav-user").value = p.davUser || "";
          body.querySelector("#sync-dav-key").value = p.davKey || "";
          const e2eeChk = body.querySelector("#e2ee-on");
          if (e2eeChk) e2eeChk.checked = !!p.e2eeOn;
          const e2eeInp = body.querySelector("#sync-e2ee-pass");
          if (e2eeInp) e2eeInp.value = p.e2eePass || "";
          s.e2eeOn = !!p.e2eeOn;
          s.e2eePass = p.e2eePass || "";
          toggleFields();
          // 本机当作新设备：不沿用旧设备的 rev / 指纹基线，随后由云端对齐（合并，不覆盖）
          s.rev = 0; s.baseHash = ""; s.lastPush = 0;
          s.device ||= uid("dev");
          s.enabled = true;
          body.querySelector("#sync-enabled").checked = true;
          saveForm(s);
          setStatus("配对配置已导入，正在测试连接…");
          body.querySelector('[data-k="test"]').click();
        } catch (e) { setStatus(`导入失败：${e?.message || e}`, true); }
      };
      body.querySelector('[data-k="doctor"]').onclick = () => { runDoctor(); };

      /* 本地 vs 云端 谁最新：用内容指纹（SHA-256）比较，不看设备时钟。
         - 云端 hash === 本地 baseHash：云端没被别的设备改过
         - 不一致：云端有别的设备写入的新内容 → 先下载合并
         - 本机 updatedAt 晚于 lastPush：本机有还没上传的修改 → 上传 */
      async function refreshCompare() {
        const box = body.querySelector("#sync-compare");
        if (!box) return;
        if (!apiCfg()) {
          box.textContent = "填写并保存云同步配置后，这里会显示本地与云端哪边更新、该怎么同步。";
          return;
        }
        box.textContent = "正在比对本机与云端的内容指纹…";
        try {
          const m = await cloudCheck(apiCfg());
          if (!m) {
            box.textContent = "云端还没有笔记数据：本机首次上传后即建立基准，其它设备登录后会自动下载。";
            return;
          }
          const remoteNewer = !!(m.hash && s.baseHash && m.hash !== s.baseHash);
          const noBase = !s.baseHash && !!m.hash;
          const localUnsaved = (S.db?.updatedAt || 0) > (s.lastPush || 0) + 1500;
          const localTime = fmtTime(S.db?.updatedAt || 0);
          const cloudTime = fmtTime(m.updatedAt || 0);
          let verdict, bad = false;
          if (!!m.enc && !s.e2eeOn) {
            bad = true;
            verdict = "云端已开启端到端加密 —— 请展开下方「端到端加密」勾选并填写同步密码，再点「立即下载」";
          } else if (!!m.enc && s.e2eeOn && !s.e2eePass) {
            bad = true;
            verdict = "云端已加密，但本机还没填同步密码 —— 请填写后重试";
          } else if (!m.enc && s.e2eeOn && s.e2eePass && (remoteNewer || noBase || localUnsaved)) {
            verdict = "本机已启用端到端加密，云端仍是明文 —— 点「立即上传」切换为加密（请确认所有设备已升级到本版本）";
          } else if (remoteNewer || noBase) {
            verdict = "云端有别的设备写入的新内容 —— 先点「立即下载」合并（两端内容都会保留），合并结果会自动传回云端";
          } else if (localUnsaved) {
            verdict = "本机有尚未上传的修改 —— 点「立即上传」即可（上传前会再核对一次云端有没有被别人改动）";
          } else {
            verdict = "本机与云端内容一致，无需操作";
          }
          box.innerHTML =
            `<div><b>本机</b>：最近修改 ${esc(localTime)} · ${localUnsaved ? "有未上传修改" : "已同步"} · 上次上传 ${s.lastPush ? esc(fmtTime(s.lastPush)) : "从未"}</div>` +
            `<div><b>云端</b>：最近更新 ${esc(cloudTime)} · rev ${m.rev || 0} · 写入设备 ${esc(m.device || "未知")} · ${m.enc ? "🔒 已端到端加密" : "未加密"}</div>` +
            `<div class="sc-verdict" style="color:${bad ? "var(--md-error,#b3261e)" : "var(--md-primary,#006a6a)"}"><b>判定</b>：${esc(verdict)}</div>`;
        } catch (e) {
          box.textContent = `比对失败：${e?.message || e}`;
        }
      }
      refreshCompare();

      body.querySelector('[data-k="help"]').onclick = () => {
        api.openExternal("https://github.com/augustusu962995/moyun-notes/blob/main/docs/" + encodeURIComponent("云同步说明书.md")).catch((e) => toast(String(e), "err"));
      };
      body.querySelector('[data-k="checkupd"]').onclick = () => {
        closeModal();
        checkForUpdate(true); // 未配置更新源时会弹出设置
      };
      body.querySelector('[data-k="test"]').onclick = async () => {
        saveForm(s);
        if (!apiCfg()) {
          setStatus(needMsg(), true);
          return;
        }
        setStatus("正在测试…");
        try {
          const msg = await cloudTest(apiCfg() || {});
          s.enabled = body.querySelector("#sync-enabled").checked;
          await saveSyncMeta(); // 只存配置，不触发 saved → 自动上传
          refreshHero();
          // 新设备常见困惑：连接成功但本地是空的。连接通过后直接把云端笔记拉下来。
          let remote = null;
          try { remote = await cloudCheck(apiCfg() || {}); } catch {}
          if (remote && !S.db?.notebooks?.length && (remote.rev || 0) > (s.rev || 0)) {
            resetAutoPullGuard();
            setStatus("连接成功，正在下载云端笔记…");
            const r = await cloudPull(S.ws.dir, apiCfg(), remote.rev, remote.assets || [], remote.updatedAt || 0);
            await applyPull(r.rev, r.hash, `已下载云端笔记 rev ${r.rev}，正在刷新…`, false, true);
          } else {
            setStatus(msg + " ✔");
            refreshCompare();
          }
        } catch (e) {
          setStatus(String(e), true);
        }
      };
      body.querySelector('[data-k="now"]').onclick = async () => {
        saveForm(s);
        if (!apiCfg()) {
          setStatus("请先填写完整配置再上传", true);
          return;
        }
        setStatus("正在上传…");
        const ok = await pushNow();
        if (ok) { toast(`已上传到${providerName()}`, "ok"); refreshCompare(); }
      };
      body.querySelector('[data-k="pull"]').onclick = async () => {
        resetAutoPullGuard();
        saveForm(s);
        if (!apiCfg()) {
          setStatus("请先填写完整配置再下载", true);
          return;
        }
        setStatus("正在检查云端…");
        syncUi("syncing", "正在拉取…", "正在检查云端并下载合并");
        try {
          const m = await cloudCheck(apiCfg() || {});
          if (!m) {
            setStatus("云端还没有数据，先在别的设备上传");
            syncUi("ok", "已同步", "云端还没有数据；在别的设备上传后这里会自动同步");
            return;
          }
          const r = await cloudPull(S.ws.dir, apiCfg(), m.rev, m.assets || [], m.updatedAt || 0);
          await applyPull(r.rev, r.hash, `已拉取 rev ${r.rev}（${r.assets} 个新附件），正在刷新…`, false, true);
        } catch (e) {
          setStatus(String(e), true);
          syncUi("error", "拉取失败", `从云端下载失败：${e}`, "open", true);
        }
      };
      function saveForm(s2) {
        s2.provider = provider;
        s2.bucket = body.querySelector("#sync-bucket").value.trim();
        s2.region = body.querySelector("#sync-region").value.trim() || "ap-guangzhou";
        s2.id = body.querySelector("#sync-id").value.trim();
        // 密钥框留空表示沿用已保存的密钥（真实值在内存 s2 中，由系统凭据库回填）
        const newKey = body.querySelector("#sync-key").value.trim();
        if (newKey) s2.key = newKey;
        s2.davUrl = body.querySelector("#sync-dav-url").value.trim() || "https://dav.jianguoyun.com/dav/";
        s2.davUser = body.querySelector("#sync-dav-user").value.trim();
        const newDavKey = body.querySelector("#sync-dav-key").value.trim();
        if (newDavKey) s2.davKey = newDavKey;
        const e2eeOnEl = body.querySelector("#e2ee-on");
        if (e2eeOnEl) s2.e2eeOn = e2eeOnEl.checked;
        const newPass = body.querySelector("#sync-e2ee-pass").value;
        if (newPass) s2.e2eePass = newPass; // 留空 = 不修改已保存的同步密码
        s2.enabled = body.querySelector("#sync-enabled").checked;
        saveSyncMeta(); // 配置变更静默落盘，避免“测试连接”就触发上传
      }
    },
  });
}

export function initSync() {
  bindSyncUi();
  const s0 = cfg(); // 初始化默认值
  if (s0.enabled && apiCfg()) syncUi("syncing", "核对中…", "启动后正在核对云端内容");
  else syncUi("off", "未开启同步", "点击配置云同步（换手机也能看到笔记）");
  on("saved", () => pushSoon());
  setInterval(pullCheck, 60000);
  // 启动后尽快核对云端（1.2 秒），明显早于保存触发的 3.5 秒上传。
  // 门闩 bootPullDone 保证在核对完成前，任何 saved 都不会触发上传抢跑。
  // 若本地正在表格迁移/推送（S.migrating），推迟到迁移完成后再核对。
  setTimeout(() => {
    if (S.migrating) { setTimeout(pullCheck, 4000); return; }
    pullCheck();
  }, 1200);
}
