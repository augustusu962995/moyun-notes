/* 云同步：腾讯云 COS / 坚果云 WebDAV —— 设置界面 + 保存后自动上传 + 定时拉取 */
import { $, $$, esc, toast, uid, openModal, closeModal, fmtTime } from "./util.js";
import { holdForClose } from "./close-guard.js";
import { mergeWorkspace, pageBase } from "./sync-merge.js";
import { S, saveNow, on, emit, syncRevision } from "./store.js";
import * as api from "./api.js";
import { checkForUpdate, currentVersion, openUpdateSourceModal } from "./update.js";
import { createPairing, openPairing, packPairing, unpackPairing } from "./pairing.js";
import { renderAll } from "./ui.js";

let pushTimer = null;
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
// 每次启动和切换目标后都重新核对。待上传状态随本地 prefs 保存，刷新后仍有效。
let checkedTarget = null;
function openBootGate() {
  checkedTarget = endpoint(cfg());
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
    // 坚果云 / WebDAV
    davUrl: "https://dav.jianguoyun.com/dav/",
    davUser: "",
    rev: 0,
    device: uid("dev"),
    lastPush: 0,
    // 端到端加密（可选）：e2eeOn=true 时同步载荷/附件在本机加密后再上传，云端只存密文。
    // e2eePass 是同步密码（属于敏感凭据，由 Rust secrets 模块存入系统凭据库，不落明文 JSON）。
    e2eeOn: false,
    // 上次成功同步后，云端主数据的内容指纹（Rust 用脱敏后的内容算 SHA256）。
    // 跨设备一致可比，用作乐观锁基线：云端当前 hash 与它不符 = 别的设备改过云端。
    baseHash: "",
  };
  const s = p.sync;
  s.provider ||= s.davUser && !s.bucket ? "webdav" : "cos";
  s.davUrl ||= "https://dav.jianguoyun.com/dav/";
  return s;
}

function isWebdav() {
  return cfg()?.provider === "webdav";
}

function providerName() {
  return isWebdav() ? "坚果云 WebDAV" : "腾讯云 COS";
}

function apiCfg(s = cfg()) {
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
function cloudTest(c) { return c.url ? api.webdavTest(c) : api.cosTest(c); }
function cloudCheck(c) { return isWebdav() ? api.webdavCheck(c) : api.cosCheck(c); }
function cloudPush(dir, c, device, rev, since, baseHash) {
  return isWebdav()
    ? api.webdavPush(dir, c, device, rev, since, baseHash)
    : api.cosPush(dir, c, device, rev, since, baseHash);
}
function cloudPull(dir, c, rev, assets, updatedAt) {
  return isWebdav() ? api.webdavPull(dir, c, rev, assets, updatedAt) : api.cosPull(dir, c, rev, assets, updatedAt);
}

function needMsg(s = cfg()) {
  if (s?.e2eeOn && !s.e2eePass) return "已勾选端到端加密，请填写同步密码（或取消勾选恢复明文同步）";
  return s?.provider === "webdav"
    ? "请先填写 WebDAV 地址、账号和应用密码"
    : "请先填写 Bucket、地域、SecretId 和 SecretKey";
}

// 与常规保存共用 api.saveDb 的串行写入队列，不发 saved 事件。
const metaFailures = new WeakSet();
let activeMerge = null;
export function saveSyncMeta() {
  return holdForClose(writeSyncMeta());
}

async function writeSyncMeta() {
  // 合并期间设置窗口也可能请求保存。等内存指向最终结果后，再序列化当前库。
  if (activeMerge) await activeMerge.catch(() => {});
  const s = cfg();
  try {
    await api.saveDb(JSON.stringify(S.db));
    metaFailures.delete(s);
    emit("sync-settings");
    return true;
  } catch (e) {
    metaFailures.add(s);
    syncUi("error", "同步记录保存失败", "本机未能保存同步状态，请检查磁盘空间后重试。" + String(e), "open", true);
    return false;
  }
}

// 自动检查、手动下载和推送按顺序执行，不允许两个旧回调交叉提交。
let syncQueue = Promise.resolve();
function enqueue(task) {
  const result = syncQueue.then(task);
  syncQueue = result.catch(() => {});
  return result;
}

function endpoint(s) {
  return JSON.stringify(s.provider === "webdav" ? ["webdav", s.davUrl, s.davUser] : ["cos", s.bucket, s.region, s.id]);
}

function sameTarget(s, c) {
  return cfg() === s && s.enabled && JSON.stringify(c) === JSON.stringify(apiCfg());
}

function resetTarget(s) {
  checkedTarget = null;
  clearTimeout(pushTimer);
  resetAutoPullGuard();
  s.rev = 0;
  s.baseHash = "";
  s.lastPush = 0;
  s.basePages = 0;
  s.pendingUpload = false;
  delete s.pageBase;
}

async function download(c, m, pushAfter = false, manual = false) {
  if ((!manual && !cfg()?.enabled) || JSON.stringify(c) !== JSON.stringify(apiCfg())) throw Error("同步设置已变化，请重试");
  const r = await cloudPull(S.ws.dir, c, m.rev, m.assets || [], m.updatedAt || 0);
  if ((!manual && !cfg()?.enabled) || JSON.stringify(c) !== JSON.stringify(apiCfg())) throw Error("同步设置已变化，请重试");
  return applyPull(r, pushAfter, manual);
}

export function applyPull(report, pushAfter = false, manual = false) {
  if (activeMerge) return Promise.reject(Error("正在合并另一份笔记，请稍后重试"));
  const s = cfg(), c = apiCfg(), enabled = s.enabled;
  const valid = () => s === cfg() && s.enabled === enabled && JSON.stringify(c) === JSON.stringify(apiCfg());
  activeMerge = commitPull(report, pushAfter, manual, valid).finally(() => { activeMerge = null; });
  return holdForClose(activeMerge);
}

async function commitPull(report, pushAfter, manual, valid) {
  const { database, rev, hash } = report;
  if (S.dirty || S.saving) await saveNow();
  if (!valid()) throw Error("同步设置已变化，已停止合并");
  const local = S.db;
  const before = JSON.stringify(local);
  const remote = JSON.parse(database);
  const { db, conflicts, needsPush } = await mergeWorkspace(local, remote, hash);
  const changed = () => S.db !== local || !valid() || S.dirty || S.saving || JSON.stringify(local) !== before;
  if (changed() || document.activeElement?.isContentEditable) {
    scheduleAutoPullRetry(4000);
    throw Error("正在编辑，已推迟合并");
  }
  const sc = db.prefs.sync;
  sc.rev = rev;
  sc.basePages = countPages(db);
  sc.pendingUpload = !!(pushAfter || needsPush);
  await api.saveDb(JSON.stringify(db), true);
  if (changed()) {
    // 原生写入期间用户继续编辑，不把旧快照覆盖回内存。保留旧基线以再次合并。
    await saveNow();
    scheduleAutoPullRetry(4000);
    throw Error("写入期间笔记有新修改，已保存本机版本并安排重试");
  }
  // 设置窗口可能仍持有原有对象引用。
  db.prefs.sync = Object.assign(local.prefs.sync, sc);
  S.db = db;
  metaFailures.delete(db.prefs.sync);
  emit("sync-applied");
  const page = db.pages[S.pageId] || db.pages[conflicts[0]] || Object.values(db.pages)[0];
  S.pageId = page?.id || null;
  S.sectionId = page?.sectionId || null;
  S.notebookId = page?.notebookId || null;
  S.selBlock = S.editingBlock = null;
  S.selBlocks = [];
  S.undo = [];
  S.redo = [];
  S.lastSaved = Date.now();
  openBootGate();
  try { renderAll(); } catch (e) { console.error("同步后界面刷新失败", e); }
  const message = conflicts.length ? `已保留 ${conflicts.length} 份同步冲突副本，可搜索“同步冲突副本”核对` : "已合并云端笔记";
  if (manual || conflicts.length) toast(message, conflicts.length ? "warn" : "ok");
  clearTimeout(pushTimer);
  if (db.prefs.sync.pendingUpload && db.prefs.sync.enabled) scheduleUpload(900);
  else if (db.prefs.sync.pendingUpload) syncUi("stale", "本机有待上传修改", "已合并，开启自动同步后可上传");
  else syncUi("ok", "已同步", message);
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

function scheduleUpload(delay) {
  const s = cfg();
  if (!s?.enabled || !s.pendingUpload || !apiCfg()) return;
  const target = endpoint(s), config = apiCfg();
  clearTimeout(pushTimer);
  syncUi("stale", "待上传", "本机有修改，上传前会再次检查云端");
  if (checkedTarget !== target) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    return enqueue(() => {
      if (!sameTarget(s, config) || !s.pendingUpload || endpoint(s) !== target) return false;
      return pushOnce(true);
    }).catch(() => {});
  }, delay);
}

export function pushSoon() { scheduleUpload(3500); }

export function pushNow({ automatic = false } = {}) {
  const s = cfg(), c = apiCfg();
  if (!s?.enabled || !c) return Promise.resolve(false);
  clearTimeout(pushTimer);
  return enqueue(() => sameTarget(s, c) ? pushOnce(automatic) : false);
}

async function pushOnce(automatic) {
  const s = cfg();
  const c = apiCfg();
  if (!s?.enabled || !c || unverified.has(s)) return false;
  syncUi("syncing", "同步中…", "正在检查云端并上传本次修改");
  try {
    // 安全闸（内容哈希乐观锁）：云端当前内容指纹 != 本地上次同步的基线，
    // 说明这期间别的设备改过云端——直接覆盖会丢对方数据，必须先合并拉取。
    // 彻底弃用「remote.rev > 本地 rev」判断：rev 是每台设备各自 +1 的计数器，
    // 两台设备数字不可比（公司的 rev 可能数值更高但内容更旧），正是覆盖的根因。
    const remote = await cloudCheck(c);
    if (!sameTarget(s, c)) return false;
    if (automatic && !remote && (s.baseHash || s.rev)) {
      syncUi("warn", "找不到云端清单", "请核对同步地址。确认要在空云端重建时，可手动上传。", "open", true);
      return false;
    }
    const localLen = remote && !remote.hash ? new Blob([JSON.stringify(S.db)]).size : 0;
    const localPages = countPages(S.db);
    const lostPages = pagesDropped(localPages, s.basePages);
    const contentBehind = legacySizeBehind(localLen, remote?.dbBytes, remote?.hash);
    const cloudChanged = !!(remote?.hash && remote.hash !== s.baseHash);
    if (cloudChanged) {
      if (!canAutoPullNow()) {
        deferAutoPull();
        return false;
      }
      syncUi("syncing", "同步中…", `云端已被其它设备更新（指纹 ${remote.hash.slice(0, 10)}），正在合并后再上传`);
      setStatus(`云端已被其它设备更新（指纹 ${remote.hash.slice(0, 10)}），正在合并后再上传…`);
      try {
        await download(c, remote, true);
        return false; // 合并完成，实际上传尚未完成。
      } catch (e) {
        if (!sameTarget(s, c)) return false;
        syncUi("error", "合并云端失败", `已暂停上传以免覆盖云端内容：${e}`, "open", true);
        return false;
      }
    }
    if (remote && (lostPages || contentBehind || (!remote.hash && remote.rev > (s.rev || 0)))) {
      // 不再弹横幅让用户手动下载：自动拉取云端并合并（两端内容都保留），合并完自动刷新后重新上传
      if (!canAutoPullNow()) { deferAutoPull(); return false; }
      const why = lostPages
        ? `本机页面（${localPages} 篇）少于上次同步（${s.basePages} 篇）`
        : "云端还是旧格式数据";
      syncUi("syncing", "正在自动合并…", `检测到${why}，自动下载云端并合并（两边内容都会保留）`);
      setStatus(`检测到${why}，正在自动合并…`);
      try {
        await download(c, remote);
        return false;
      } catch (e) {
        if (!sameTarget(s, c)) return false;
        syncUi("error", "自动合并失败", `下载云端内容失败：${e}；稍后会自动重试。`, "open", true);
        return false;
      }
    }
    if (!S.db?.notebooks?.length && !(s.baseHash && (S.db?.trashed?.length || Object.keys(S.db?.purgedPages || {}).length))) {
      syncUi("warn", "本地没有笔记", "本地还没有笔记，请先「立即下载」取回云端内容，避免上传空数据。", "pull", true);
      return false;
    }
    // 把基线传给 Rust 做服务端乐观锁：若上传前云端 hash 又变了，Rust 会拒绝覆盖。
    while (S.dirty || S.saving) await saveNow();
    const started = Date.now();
    const revision = syncRevision();
    if (!sameTarget(s, c)) return false;
    const r = await cloudPush(S.ws.dir, c, s.device, s.rev || 0, s.lastPush || 0, s.baseHash || "");
    const uploaded = JSON.parse(r.database);
    const base = await pageBase(uploaded, r.hash);
    if (!sameTarget(s, c)) return false;
    s.pageBase = base;
    s.rev = r.rev;
    s.lastPush = started;
    s.baseHash = r.hash; // 推成功，基线前移到本次内容
    s.basePages = countPages(uploaded);
    s.pendingUpload = syncRevision() !== revision;
    openBootGate();
    clearTimeout(pushTimer);
    if (!await saveSyncMeta()) return false;
    if (!sameTarget(s, c)) return false;
    if (s.pendingUpload) {
      scheduleUpload(3500);
      return false;
    }
    syncUi("ok", "已同步", `已上传本次修改到云端 · rev ${r.rev}${fmtTime(s.lastPush) ? " · " + fmtTime(s.lastPush) : ""}`);
    return true;
  } catch (e) {
    if (!sameTarget(s, c)) return false;
    syncUi("error", "上传失败", `未能确认本次上传：${e}${s.pendingUpload ? "。本机修改仍待上传，联网后会重试。" : ""}`, "open", true);
    return false;
  }
}

/* ---------- 定时拉取 ---------- */

// 启动时系统凭据可能尚未解锁。只补回缺失字段，不重新加载或替换内存中的笔记。
let restoring = null;
function restoreCredentials(s) {
  if (restoring?.s === s) return restoring.promise;
  const fields = [s.provider === "webdav" ? "davKey" : "key"];
  if (s.e2eeOn) fields.push("e2eePass");
  // 空字符串可能是用户刚点了清除。只恢复原生加载时完全缺失的凭据。
  const missing = fields.filter(k => s[k] == null);
  if (!api.isTauri || !missing.length) {
    syncUi("warn", "同步配置不完整", needMsg(s), "open");
    return Promise.resolve();
  }
  const target = endpoint(s);
  const job = {s};
  job.promise = (async () => {
    let saved;
    try { saved = JSON.parse(await api.loadDb())?.prefs?.sync; } catch {}
    if (cfg() !== s || !s.enabled || endpoint(s) !== target) return;
    if (saved?.enabled && !!saved.e2eeOn === !!s.e2eeOn) {
      saved.provider ||= saved.davUser && !saved.bucket ? "webdav" : "cos";
      saved.davUrl ||= "https://dav.jianguoyun.com/dav/";
      if (endpoint(saved) === target && saved.device === s.device) {
        for (const k of missing) if (s[k] == null && saved[k]) s[k] = saved[k];
      }
    }
    if (apiCfg(s)) {
      emit("sync-settings");
      return pullCheck();
    }
    syncUi("warn", "暂未读取到同步凭据", "自动同步已开启，将重试读取本机凭据。若仍未恢复，请打开云同步检查账号及密钥。", "open");
  })().finally(() => { if (restoring === job) restoring = null; });
  restoring = job;
  return job.promise;
}

let checking = null;
export function pullCheck() {
  const s = cfg(), c = apiCfg();
  if (!s?.enabled) return Promise.resolve();
  if (!c) return restoreCredentials(s);
  if (writingConnection.has(s)) return Promise.resolve();
  if (unverified.has(s)) {
    return verifySavedConnection(s, JSON.stringify(c), true).then(ok => {
      if (ok && sameTarget(s, c)) return pullCheck();
    });
  }
  if (checking && checking.s === s && sameTarget(s, checking.c)) return checking.promise;
  const job = { s, c };
  job.promise = enqueue(() => sameTarget(s, c) && checkOnce(s, c)).finally(() => {
    if (checking === job) checking = null;
  });
  checking = job;
  return job.promise;
}

async function checkOnce(s, c) {
  try {
    const m = await cloudCheck(c);
    if (!sameTarget(s, c)) return;
    if (metaFailures.has(s) && !await saveSyncMeta()) return;
    if (!sameTarget(s, c)) return;
    if (!m) {
      openBootGate();
      if (s.baseHash || s.rev) {
        syncUi("warn", "找不到云端清单", "已暂停自动上传。请核对地址和账号，确认后可手动重建。", "open", true);
      } else if (s.pendingUpload) scheduleUpload(900);
      else syncUi("stale", "等待首次上传", "云端还没有数据，可点击立即上传建立首份副本");
      return;
    }
    // 仅对没有指纹的旧清单读取本地文件体积，指纹一致时不改写已同步页数。
    let localLen = 0;
    if (!m.hash && m.dbBytes > 0) {
      localLen = new Blob([await api.loadDb()]).size;
      if (!sameTarget(s, c)) return;
    }
    const contentBehind = pagesDropped(countPages(S.db), s.basePages) || legacySizeBehind(localLen, m.dbBytes, m.hash);
    const cloudChanged = m.hash ? m.hash !== s.baseHash : m.rev > (s.rev || 0) && m.device !== s.device;
    // 第四阶段已有页面指纹，但没有持久化的待上传标记。升级时仅核对一次。
    // 没有明确删除记录的缺页不能被当作删除，需先从云端补回。
    let missing = false, recovered = false;
    if (!cloudChanged && !contentBehind && s.pendingUpload == null && m.hash
        && s.pageBase?.hash === m.hash && s.pageBase.pages) {
      const old = s.pageBase.pages;
      const current = (await pageBase(S.db, m.hash)).pages;
      if (!sameTarget(s, c)) return;
      missing = Object.keys(old).some(id => !Object.hasOwn(current, id));
      if (!missing && s.pendingUpload == null) {
        s.pendingUpload = Object.keys(current).some(id => current[id] !== old[id]);
        recovered = true;
      }
    }
    if (cloudChanged || contentBehind || missing) {
      if (!canAutoPullNow()) { deferAutoPull(); return; }
      syncUi("syncing", "正在拉取…", "正在下载并合并云端修改");
      try {
        await download(c, m);
      } catch (e) {
        if (sameTarget(s, c)) syncUi("error", "拉取失败", `未完成合并：${e}。稍后会自动重试。`, "open", true);
      }
      return;
    }
    // 第五阶段只保存页面指纹。仅在同一基线下补取一次实际云端目录，
    // 不能把本机刚改过的名称或排序误记成上次同步结果。
    if (m.hash && s.pageBase?.hash === m.hash && !s.pageBase.tree && !s.pendingUpload) {
      try {
        const ref = await cloudPull(S.ws.dir, c, m.rev, m.assets || [], m.updatedAt || 0);
        if (!sameTarget(s, c)) return;
        if (ref.hash !== m.hash) { scheduleAutoPullRetry(4000); return; }
        const base = await pageBase(JSON.parse(ref.database), ref.hash);
        if (!sameTarget(s, c)) return;
        s.pageBase = base;
        recovered = true;
      } catch (error) {
        if (sameTarget(s, c)) syncUi("error", "目录核对失败", String(error), "open", true);
        return;
      }
    }
    if (recovered || m.rev !== (s.rev || 0)) {
      s.rev = m.rev;
      if (!await saveSyncMeta() || !sameTarget(s, c)) return;
    }
    openBootGate();
    if (s.pendingUpload) scheduleUpload(900);
    else syncUi("ok", "已同步", `云端无新改动 · 核对于 ${fmtTime(Date.now())}`);
  } catch (e) {
    if (!sameTarget(s, c)) return;
    syncUi("stale", s.pendingUpload ? "离线，待上传" : "暂时连不上云端", `联网后会重新核对（${e?.message || e || "网络异常"}）`);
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

// 对话框关闭不撤销已确认的连接。新连接、暂停、清除操作才使旧请求失效。
let attempt = 0;
const unverified = new WeakSet();
const writingConnection = new WeakMap();
async function verifySavedConnection(s, expected, enabled) {
  if (!api.isTauri) { unverified.delete(s); return true; }
  const device = s.device, target = endpoint(s);
  let stored;
  try { stored = JSON.parse(await api.loadDb())?.prefs?.sync; } catch {}
  if (cfg() !== s || s.enabled !== enabled || endpoint(s) !== target
      || JSON.stringify(apiCfg(s)) !== expected) return false;
  if (stored && stored.device === device && stored.enabled === enabled
      && endpoint(stored) === target && (!enabled || JSON.stringify(apiCfg(stored)) === expected)) {
    unverified.delete(s);
    return true;
  }
  unverified.add(s);
  syncUi("error", "未能确认同步设置", enabled
    ? "本机未能读回已保存的账号或凭据，请检查本机存储。稍后将重新核对。"
    : "未能确认暂停状态已保存，请检查本机存储后重试。", "open", true);
  return false;
}

export function openSyncModal() {
  const s = cfg();
  const webdav = s.provider === "webdav";
  let dismissed = false;
  const closed = openModal({
    title: "云同步设置",
    wide: true,
    body: `
      <div class="sync-form">
        <div class="sync-hero">
          <div class="sync-hero-main">
            <div class="sync-hero-title">多设备同步</div>
            <p class="sync-tip">笔记默认只存在本机，不开同步不会上传。开启后保存约 3 秒自动上传，离线修改会保存在本机，联网后自动重试。其他设备每分钟核对一次，两边都改过会逐页合并，不会整份覆盖。保存连接后，密码框保持空白，下次启动无需重填。</p>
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
            <span class="sync-big-main"><b id="sync-quick-title">连接云端</b><small id="sync-quick-tip">填写云端参数后选择「连接并自动同步」，下次打开自动连接。</small></span>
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
          <label>SecretKey <em class="key-badge" data-key-badge="key">${s.key ? "本机已保存" : "未设置"}</em>
            <span class="key-row"><input id="sync-key" type="password" value="" autocomplete="off" placeholder="${s.key ? "已保存，留空不修改" : "请粘贴 SecretKey"}">${s.key ? '<button type="button" class="key-clear" data-sync-clear="key">清除</button>' : ""}</span></label>
        </div>
        <div id="sync-fields-webdav" ${webdav ? "" : "hidden"}>
          <ol class="sync-steps">
            <li><b>登录坚果云网页版</b> → 右上角账号 → <b>安全选项</b> → <b>第三方应用管理</b> → 添加应用（名字随便，如「墨云笔记」）</li>
            <li>复制生成的那串<b>应用密码</b>（不是登录密码）；WebDAV 地址已自动填好 <code>https://dav.jianguoyun.com/dav/</code></li>
            <li>下面填<b>邮箱 + 应用密码</b> → 点「连接并自动同步」，下次打开会自动连接</li>
          </ol>
          <p class="sync-tip">其它标准 WebDAV 服务（Nextcloud 等）也可以，只需改地址。另一台设备不用重复填：用弹窗上方的「和另一台设备配对」，生成配对文本带过去即可。</p>
          <label>WebDAV 地址<input id="sync-dav-url" value="${esc(s.davUrl)}" placeholder="https://dav.jianguoyun.com/dav/"></label>
          <label>账号（邮箱）<input id="sync-dav-user" value="${esc(s.davUser)}" placeholder="you@example.com"></label>
          <label>应用密码 <em class="key-badge" data-key-badge="davKey">${s.davKey ? "本机已保存" : "未设置"}</em>
            <span class="key-row"><input id="sync-dav-key" type="password" value="" autocomplete="off" placeholder="${s.davKey ? "已保存，留空不修改" : "请粘贴应用密码"}">${s.davKey ? '<button type="button" class="key-clear" data-sync-clear="davKey">清除</button>' : ""}</span></label>
        </div>
        <div class="sync-row">
          <button class="btn primary" data-k="connect">连接并自动同步</button>
          <button class="btn" data-k="test">仅测试连接</button>
          <button class="btn" data-k="doctor">同步体检</button>
          <button class="btn" data-k="checkupd">检查更新</button>
          <button class="btn" data-k="now">立即上传</button>
          <button class="btn" data-k="pull">立即下载</button>
          <label class="sync-enable"><input type="checkbox" id="sync-enabled" ${s.enabled ? "checked" : ""}> 开启自动同步</label>
        </div>
        <details class="sync-e2ee" ${s.e2eeOn ? "open" : ""}>
          <summary>🔒 端到端加密（高级）：云端只存密文，服务商也看不到笔记内容</summary>
          <label class="sync-enable" style="margin:8px 0"><input type="checkbox" id="e2ee-on" ${s.e2eeOn ? "checked" : ""}> 启用端到端加密（AES-256-GCM，密钥由同步密码经 Argon2id 派生）</label>
          <label>同步密码 <em class="key-badge" data-key-badge="e2eePass">${s.e2eePass ? "本机已保存" : "未设置"}</em>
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
            <li><b>坚果云（推荐，轻量使用免费）</b>：网页版 → 账号 → 安全选项 → 第三方应用管理 → 添加应用，生成<b>应用密码</b>（不是登录密码）；回到本弹窗选「坚果云 WebDAV」，填邮箱 + 应用密码 → 连接并自动同步。免费版每月上传 1 GB、下载 3 GB；专业版约 199.90 元/年（30 GB、流量不限，以官网为准）。</li>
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
          ++attempt;
          s[f] = "";
          const sel = f === "key" ? "#sync-key" : f === "davKey" ? "#sync-dav-key" : "#sync-e2ee-pass";
          const ph = f === "key" ? "请粘贴 SecretKey" : f === "davKey" ? "请粘贴应用密码" : "设置一个只有你知道的同步密码（建议 10 位以上）";
          const inp = body.querySelector(sel);
          if (inp) { inp.value = ""; inp.placeholder = ph; }
          btn.remove();
          const badge = btn.closest("label")?.querySelector(".key-badge");
          if (badge) badge.textContent = "未设置";
          refreshHero();
          saveSyncMeta();
        };
      });

      const advBox = body.querySelector("#sync-advanced");
      const pairBox = body.querySelector("#sync-pair-box");
      function refreshHero() {
        const el = body.querySelector("#sync-hero-state");
        if (!el) return;
        const cur = cfg();
        const on = !!(cur?.enabled && apiCfg() && !unverified.has(cur));
        const pn = cur?.provider === "webdav" ? "坚果云 WebDAV" : "腾讯云 COS";
        el.innerHTML = on
          ? `<span class="sync-state is-on">已开启自动同步</span><span class="sync-state-sub">${esc(pn)}${cur.lastPush ? " · 上次上传 " + esc(fmtTime(cur.lastPush)) : ""}</span>`
          : cur?.enabled
            ? '<span class="sync-state">自动同步已开启</span><span class="sync-state-sub">等待本机凭据</span>'
            : '<span class="sync-state">未开启自动同步</span><span class="sync-state-sub">配对或连接云端即可开启</span>';
        body.querySelector("#sync-quick-title").textContent = cur?.enabled ? "管理云连接" : "连接云端";
        body.querySelector("#sync-quick-tip").textContent = on
          ? "已保存连接，下次启动会自动同步。密码框留空即可。"
          : "填写云端参数后选择「连接并自动同步」，下次打开自动连接。";
      }
      refreshHero();
      const enabledBox = body.querySelector("#sync-enabled");
      enabledBox.onchange = async () => {
        if (enabledBox.checked) return connect();
        ++attempt;
        s.enabled = false;
        clearTimeout(pushTimer);
        resetAutoPullGuard();
        syncUi("off", "已暂停同步", "已停止自动同步，连接配置仍保留");
        refreshHero();
        return holdForClose((async () => {
          if (!await saveSyncMeta()) return false;
          return verifySavedConnection(s, JSON.stringify(apiCfg(s)), false);
        })());
      };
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
        const draft = readForm(s);
        if (!draft) return;
        docBox.hidden = false;
        const rows = [];
        const add = (state, title, text, hint = "") => rows.push(
          `<div class="sync-doc-row ${state === true ? "ok" : state === false ? "bad" : "wait"}"><span class="sync-doc-dot">${state === true ? "✓" : state === false ? "✗" : "…"}</span><b>${title}</b><span>${esc(text)}${hint ? `<small>${esc(hint)}</small>` : ""}</span></div>`
        );
        const missing = [];
        if (provider === "webdav") {
          if (!draft.davUrl) missing.push("WebDAV 地址");
          if (!draft.davUser) missing.push("账号（邮箱）");
          if (!draft.davKey) missing.push("应用密码");
        } else {
          if (!draft.bucket) missing.push("Bucket");
          if (!draft.region) missing.push("地域");
          if (!draft.id) missing.push("SecretId");
          if (!draft.key) missing.push("SecretKey");
        }
        if (draft.e2eeOn && !draft.e2eePass) missing.push("同步密码（已勾选端到端加密）");
        add(missing.length === 0, "配置完整性", missing.length ? `还缺：${missing.join("、")}` : `必填项齐全${draft.e2eeOn ? " · 已启用端到端加密" : ""}`);
        let connOk = false;
        if (missing.length === 0) {
          add(null, "连接测试", "正在连接…");
          docBox.innerHTML = rows.join("");
          try {
            const msg = await cloudTest(apiCfg(draft));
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
            const m = await (draft.provider === "webdav" ? api.webdavCheck(apiCfg(draft)) : api.cosCheck(apiCfg(draft)));
            if (!m) add(true, "云端数据", "云端还没有笔记", "在本机点「立即上传」建立首次基准");
            else {
              const drift = !!(m.hash && draft.baseHash && m.hash !== draft.baseHash);
              const encNote = m.enc ? (draft.e2eeOn ? "云端已端到端加密" : "⚠ 云端已加密，请勾选端到端加密并填同步密码") : (draft.e2eeOn ? "本机已启用加密，点「立即上传」切换云端为密文" : "云端未加密");
              add(!(m.enc && !draft.e2eeOn), "云端数据", `已有 rev ${m.rev} · 设备 ${m.device || "未知"} · 更新于 ${fmtTime(m.updatedAt || 0)} · ${m.enc ? "🔒 已加密" : "未加密"}`, `${encNote}${drift ? "；指纹与本机基线不一致：请先点「立即下载」合并（两边内容都会保留）" : "；与本机上次同步基线一致"}`);
            }
          } catch (e) { add(false, "云端数据", String(e?.message || e)); }
        } else add(null, "云端数据", "连接未通过，跳过");
        const nb = S.db?.notebooks?.length || 0;
        const pg = Object.keys(S.db?.pages || {}).length;
        add(nb > 0, "本机数据", `${nb} 个笔记本 · ${pg} 个页面`, nb ? "" : "本机没有笔记：可直接点「立即下载」取回云端笔记");
        add(!!s.enabled, "自动同步", s.enabled ? "已开启：保存后约 3 秒上传，每分钟核对云端" : "未开启，点击「连接并自动同步」后将自动保存", s.lastPush ? `上次上传 ${fmtTime(s.lastPush)}` : "从未上传");
        docBox.innerHTML = rows.join("");
      }

      /* ---- 配对码：把同步凭据加密带到另一台设备 ---- */
      const pairOutBox = body.querySelector("#pair-out-box");
      let lastPairBlob = "";
      body.querySelector('[data-k="pair-gen"]').onclick = async () => {
        if (!usesSavedConnection(s)) return;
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
        const importId = ++attempt;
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
          if (attempt !== importId || cfg() !== s || dismissed || body.querySelector("#sync-enabled") !== enabledBox) return;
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
          toggleFields();
          if (await connect(true) && !dismissed && body.querySelector("#sync-enabled") === enabledBox) {
            for (const selector of ["#pair-all-in","#pair-blob-in","#pair-code-in"]) body.querySelector(selector).value = "";
          }
        } catch (e) {
          if (attempt === importId && !dismissed && body.querySelector("#sync-enabled") === enabledBox) {
            setStatus(`导入失败：${e?.message || e}`, true);
          }
        }
      };
      body.querySelector('[data-k="doctor"]').onclick = () => { runDoctor(); };

      /* 本地 vs 云端 谁最新：用内容指纹（SHA-256）比较，不看设备时钟。
         - 云端 hash === 本地 baseHash：云端没被别的设备改过
         - 不一致：云端有别的设备写入的新内容 → 先下载合并
         - 待上传标记随编辑落盘，不用设备时钟推断同步状态。 */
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
          const localUnsaved = !!s.pendingUpload;
          const localTime = fmtTime(S.db?.updatedAt || 0);
          const cloudTime = fmtTime(m.updatedAt || 0);
          let verdict, bad = false;
          if (metaFailures.has(s)) {
            bad = true;
            verdict = "本机同步记录未能保存，请检查磁盘后重试";
          } else if (!!m.enc && !s.e2eeOn) {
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
            `<div><b>本机</b>：最近修改 ${esc(localTime)} · ${localUnsaved ? "有未上传修改" : metaFailures.has(s) ? "同步记录未保存" : "无待上传记录"} · 上次上传 ${s.lastPush ? esc(fmtTime(s.lastPush)) : "从未"}</div>` +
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
      function connect(pairing = false, testOnly = false) {
        const job = validateConnection(pairing, testOnly);
        if (testOnly) return job;
        return holdForClose(job).then(async ok => {
          if (!ok || cfg() !== s || !s.enabled) return false;
          await pullCheck();
          if (!dismissed && body.querySelector("#sync-enabled") === enabledBox) refreshCompare();
          return true;
        });
      }

      async function validateConnection(pairing, testOnly) {
        const id = ++attempt;
        const candidate = readForm(s, pairing);
        const c = candidate && apiCfg(candidate);
        if (!c) {
          enabledBox.checked = !!s.enabled;
          if (candidate) setStatus(needMsg(candidate), true);
          advBox.open = true;
          return;
        }
        const active = () => id === attempt && cfg() === s;
        const visible = () => !dismissed && body.querySelector("#sync-enabled") === enabledBox;
        const original = JSON.stringify(apiCfg());
        setStatus(testOnly ? "正在测试连接…" : "正在验证并保存连接…");
        try {
          await cloudTest(c);
          if (!active() || original !== JSON.stringify(apiCfg())) return;
          // 使用点击时的连接参数；不要从重新打开的弹窗读取另一份表单。
          const latest = visible() ? readForm(s, pairing) : {...s};
          if (!visible()) {
            const fields = candidate.provider === "webdav" ? ["davUrl","davUser","davKey"] : ["bucket","region","id","key"];
            if (pairing) fields.push("davUrl","davUser","davKey","bucket","region","id","key");
            for (const field of [...fields, "provider", "e2eeOn", "e2eePass"]) {
              if (Object.hasOwn(candidate, field)) latest[field] = candidate[field];
            }
          }
          if (!latest || JSON.stringify(apiCfg(latest)) !== JSON.stringify(c)) {
            setStatus("参数已变化，请重新连接", true);
            return;
          }
          if (testOnly) {
            if (!visible()) return;
            setStatus("连接测试成功。设置未更改，点击「连接并自动同步」可保存并在下次启动时自动连接。");
            return;
          }
          latest.enabled = true;
          latest.device ||= uid("dev");
          if (!await commitForm(latest, pairing)) return false;
          if (!active()) return;
          if (!await verifySavedConnection(s, JSON.stringify(c), true)) {
            if (visible()) refreshHero();
            return false;
          }
          if (!active()) return;
          resetAutoPullGuard();
          syncUi("syncing", "连接已保存", "正在核对云端，下次打开会自动连接");
          if (!visible()) return true;
          enabledBox.checked = true;
          refreshHero();
          for (const [key, field] of [["key","sync-key"],["davKey","sync-dav-key"],["e2eePass","sync-e2ee-pass"]]) {
            if (!s[key]) continue;
            const input = body.querySelector("#" + field);
            input.value = "";
            input.placeholder = "已保存，留空不修改";
            const badge = body.querySelector('[data-key-badge="' + key + '"]');
            if (badge) badge.textContent = "本机已保存";
          }
          return true;
        } catch (e) {
          if (active() && visible()) setStatus("连接未完成，" + String(e?.message || e), true);
          else if (active() && !testOnly) syncUi("error", "连接未保存", "验证未通过，请检查网络和账号后重试。", "open", true);
          return false;
        } finally {
          if (active() && visible()) enabledBox.checked = !!s.enabled;
        }
      }
      body.querySelector('[data-k="connect"]').onclick = () => connect();
      body.querySelector('[data-k="test"]').onclick = () => connect(false, true);
      body.querySelector('[data-k="now"]').onclick = async () => {
        if (!usesSavedConnection(s)) return;
        if (!apiCfg()) {
          setStatus("请先填写完整配置再上传", true);
          return;
        }
        if (!s.enabled) { setStatus("请先开启自动同步再上传", true); return; }
        setStatus("正在上传…");
        const ok = await pushNow();
        if (ok) { toast(`已上传到${providerName()}`, "ok"); refreshCompare(); }
      };
      body.querySelector('[data-k="pull"]').onclick = async () => {
        resetAutoPullGuard();
        if (!usesSavedConnection(s)) return;
        if (!apiCfg()) {
          setStatus("请先填写完整配置再下载", true);
          return;
        }
        setStatus("正在检查云端…");
        syncUi("syncing", "正在拉取…", "正在检查云端并下载合并");
        try {
          const c = apiCfg();
          const m = await cloudCheck(c);
          if (JSON.stringify(c) !== JSON.stringify(apiCfg())) return;
          if (!m) {
            setStatus("云端还没有数据，先在别的设备上传");
            syncUi("stale", "未找到云端数据", "请检查同步地址，或先在有笔记的设备上上传");
            return;
          }
          await enqueue(() => download(c, m, false, true));
        } catch (e) {
          setStatus(String(e), true);
          syncUi("error", "拉取失败", `从云端下载失败：${e}`, "open", true);
        }
      };
      function readForm(current, pairing = false) {
        const s2 = {...current};
        const davUrl = body.querySelector("#sync-dav-url").value.trim() || "https://dav.jianguoyun.com/dav/";
        const davUser = body.querySelector("#sync-dav-user").value.trim();
        const newDavKey = body.querySelector("#sync-dav-key").value.trim();
        if (provider === "webdav" && s2.davKey && !newDavKey && (davUrl !== s2.davUrl || davUser !== s2.davUser)) {
          setStatus("地址或账号已更换，请重新填写应用密码", true);
          body.querySelector("#sync-enabled").checked = !!s2.enabled;
          return false;
        }
        s2.provider = provider;
        if (provider === "cos" || pairing) {
          s2.bucket = body.querySelector("#sync-bucket").value.trim();
          s2.region = body.querySelector("#sync-region").value.trim() || "ap-guangzhou";
          s2.id = body.querySelector("#sync-id").value.trim();
        }
        // 密钥框留空表示沿用已保存的密钥（真实值在内存 s2 中，由系统凭据库回填）
        const newKey = body.querySelector("#sync-key").value.trim();
        if (provider === "cos" && !newKey && current.id !== s2.id && current.key) {
          setStatus("SecretId 已更换，请重新填写 SecretKey", true);
          return false;
        }
        if ((provider === "cos" && newKey) || pairing) s2.key = newKey;
        if (provider === "webdav" || pairing) {
          s2.davUrl = davUrl;
          s2.davUser = davUser;
          if (newDavKey || pairing) s2.davKey = newDavKey;
        }
        const e2eeOnEl = body.querySelector("#e2ee-on");
        if (e2eeOnEl) s2.e2eeOn = e2eeOnEl.checked;
        const newPass = body.querySelector("#sync-e2ee-pass").value.trim();
        if (newPass || pairing) s2.e2eePass = newPass; // 留空 = 不修改已保存的同步密码
        s2.enabled = body.querySelector("#sync-enabled").checked;
        return s2;
      }

      async function commitForm(next, pairing = false) {
        if (s !== cfg()) return false;
        const old = {...s};
        if (pairing || endpoint(s) !== endpoint(next)) {
          resetTarget(next);
          delete s.pageBase;
        }
        const write = {};
        const wasUnverified = unverified.has(s);
        writingConnection.set(s, write);
        unverified.add(s);
        Object.assign(s, next);
        if (!s.enabled) clearTimeout(pushTimer);
        const saved = await saveSyncMeta();
        if (writingConnection.get(s) !== write) return false;
        writingConnection.delete(s);
        if (saved) return true;
        // 保存失败时恢复原配置，保留写入期间的编辑标记。
        if (s === cfg() && endpoint(s) === endpoint(next) && s.enabled === next.enabled
            && JSON.stringify(apiCfg(s)) === JSON.stringify(apiCfg(next))) {
          if (!wasUnverified) unverified.delete(s);
          const pending = s.pendingUpload;
          for (const k of Object.keys(next)) if (!Object.hasOwn(old, k)) delete s[k];
          Object.assign(s, old);
          if (pending) s.pendingUpload = true;
          if (!dismissed && body.querySelector("#sync-enabled") === enabledBox) {
            enabledBox.checked = !!s.enabled;
            refreshHero();
          }
        }
        return false;
      }

      function usesSavedConnection(current) {
        const next = readForm(current);
        if (!next) return false;
        if (endpoint(next) !== endpoint(current) || JSON.stringify(apiCfg(next)) !== JSON.stringify(apiCfg(current))) {
          setStatus("云端参数有变化，请先点「连接并自动同步」验证并保存，或点「仅测试连接」。", true);
          return false;
        }
        return true;
      }
    },
  });
  closed.then(() => { dismissed = true; });
}

export function initSync() {
  bindSyncUi();
  const s0 = cfg(); // 初始化默认值
  if (s0.enabled) syncUi("syncing", "正在恢复同步", apiCfg() ? "正在核对云端内容" : "正在读取已保存的凭据");
  else syncUi("off", "未开启同步", "点击配置云同步（换手机也能看到笔记）");
  on("saved", () => pushSoon());
  setInterval(pullCheck, 60000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !S.migrating && cfg()?.enabled && (!apiCfg() || syncUiState.kind === "stale")) pullCheck();
  });
  window.addEventListener("online", () => {
    if (!S.migrating) pullCheck();
  });
  // 启动后尽快核对云端（1.2 秒），明显早于保存触发的 3.5 秒上传。
  // 核对完成后恢复上次退出前已保存、尚未上传的修改。
  // 若本地正在表格迁移/推送（S.migrating），推迟到迁移完成后再核对。
  setTimeout(() => {
    if (S.migrating) { setTimeout(pullCheck, 4000); return; }
    pullCheck();
  }, 1200);
}
