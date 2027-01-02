import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pageBase } from "../ui/js/sync-merge.js";

let handle, disk, cloud, sync, writes, uploads, online, tick;
const label = {};
const chip = { dataset: {}, setAttribute() {}, addEventListener() {}, querySelector: () => label };
globalThis.window = {
  __TAURI__: { core: { invoke: (cmd, args) => handle(cmd, args) } },
  addEventListener(event, fn) { if (event === "online") online = fn; },
};
globalThis.document = {
  activeElement: null, addEventListener() {},
  querySelector: sel => sel === "#btn-sync-state" ? chip : null,
};
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { S, saveNow, markDirty, selectPage, scheduleSave, on } = await import("../ui/js/store.js");
const { initSync, pullCheck, pushNow, saveSyncMeta, applyPull } = await import("../ui/js/sync.js");

function local() {
  return {
    notebooks: [{ id: "n", sections: [{ id: "s", pages: ["p"] }] }],
    pages: { p: { id: "p", title: "原稿", sectionId: "s", notebookId: "n", children: [], blocks: [] } },
    trashed: [],
    prefs: { sync: { enabled: true, provider: "webdav", davUrl: "mock", davUser: "a", davKey: "dummy",
      device: "A", rev: 3, baseHash: "base", basePages: 1 } },
  };
}

function report(db, hash = "next", rev = 4) {
  const body = structuredClone(db);
  delete body.prefs;
  return { database: JSON.stringify(body), hash, rev };
}

function native(cmd, args) {
  if (cmd === "save_db") {
    disk = JSON.parse(args.json);
    writes.push(disk);
    return;
  }
  if (cmd === "save_version") return;
  if (cmd.endsWith("_check")) return cloud;
  if (cmd.endsWith("_push")) {
    uploads.push({cmd, args, title: disk.pages.p.title});
    cloud = report(disk, "upload" + uploads.length, (cloud?.rev || 0) + 1);
    return cloud;
  }
  if (cmd.endsWith("_pull")) return cloud;
  throw Error(cmd);
}

beforeEach(async t => {
  Object.assign(S, { ws: {dir: "test"}, db: local(), pageId: "p", listeners: {}, dirty: false, saving: false });
  sync = S.db.prefs.sync;
  sync.pageBase = await pageBase(S.db, "base");
  disk = structuredClone(S.db);
  cloud = report(disk, "base", 3);
  handle = native;
  uploads = [];
  writes = [];
  const timers = new Map();
  let id = 0;
  t.mock.method(globalThis, "setInterval", () => 0);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    timers.set(++id, {fn, ms});
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", id => timers.delete(id));
  tick = async ms => {
    for (const [id, timer] of [...timers]) {
      if (timer.ms === ms && timers.delete(id)) await timer.fn();
    }
  };
  initSync();
});
afterEach(() => {
  S.dirty = false;
  scheduleSave.flush();
});

async function edit(value) {
  S.db.pages.p.title = value;
  markDirty();
  await saveNow();
}

for (const provider of ["webdav", "cos"]) {
  test(provider + " 断网退出后重启，不需要再编辑即可补传并清除标记", async () => {
    Object.assign(sync, {provider, bucket: "b", region: "r", id: "u", key: "dummy"});
    handle = (cmd,args) => {
      if (cmd.endsWith("_check")) throw Error("offline");
      return native(cmd,args);
    };
    await edit("离线内容");
    await pullCheck();
    assert.equal(label.textContent, "离线，待上传");
    assert.equal(disk.prefs.sync.pendingUpload, true);
    assert.equal(uploads.length, 0);
    S.db = structuredClone(disk);
    handle = native;
    await tick(1200);
    assert.equal(label.textContent, "待上传");
    await tick(900);
    assert.deepEqual(uploads.map(x => [x.cmd, x.title]), [[provider + "_push", "离线内容"]]);
    assert.equal(disk.prefs.sync.pendingUpload, false);
    assert.equal(disk.prefs.sync.baseHash, "upload1");
    assert.equal(label.textContent, "已同步");
    await pullCheck();
    await tick(3500);
    await tick(900);
    assert.equal(uploads.length, 1);
  });
}

test("只切页和启动保存不产生待上传标记", async () => {
  await pullCheck();
  selectPage("p");
  await saveNow();
  await tick(3500);
  assert.equal(!!disk.prefs.sync.pendingUpload, false);
  assert.equal(uploads.length, 0);
});

test("实际上传失败，恢复联网事件与定时核对合并，一次补传成功", async () => {
  await pullCheck();
  await edit("new");
  let probes = 0;
  handle = (cmd,args) => {
    if (cmd === "webdav_push") throw Error("offline");
    return native(cmd,args);
  };
  await tick(3500);
  assert.equal(label.textContent, "上传失败");
  assert.equal(disk.prefs.sync.pendingUpload, true);
  handle = (cmd,args) => {
    if (cmd.endsWith("_check")) probes++;
    return native(cmd,args);
  };
  online();
  online();
  await pullCheck();
  assert.equal(probes, 1);
  await tick(900);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].args.baseHash, "base");
  assert.equal(label.textContent, "已同步");
});

test("上传期间继续输入不会被旧请求确认，下次发送新内容", async () => {
  await edit("第一稿");
  handle = (cmd, args) => {
    const result = native(cmd, args);
    if (cmd === "webdav_push" && uploads.length === 1) {
      S.db.pages.p.title = "第二稿";
      markDirty();
    }
    return result;
  };
  assert.equal(await pushNow(), false);
  assert.equal(label.textContent, "待上传");
  assert.equal(disk.prefs.sync.pendingUpload, true);
  await saveNow();
  await tick(3500);
  assert.deepEqual(uploads.map(u => u.title), ["第一稿", "第二稿"]);
  assert.equal(uploads[1].args.baseHash, "upload1");
  assert.equal(disk.prefs.sync.pendingUpload, false);
});

test("旧账号的定时任务不会把修改上传到新账号", async () => {
  await pullCheck();
  await edit("本机");
  sync.davUser = "b";
  await tick(3500);
  assert.equal(uploads.length, 0);
});

test("核对途中关闭同步，不继续发起上传", async () => {
  await edit("pending");
  handle = (cmd, args) => {
    if (cmd.endsWith("_check")) sync.enabled = false;
    return native(cmd,args);
  };
  assert.equal(await pushNow(), false);
  assert.equal(uploads.length, 0);
  assert.equal(disk.prefs.sync.pendingUpload, true);
});

test("本机写同步记录失败不会误报成功，重试只写记录", async () => {
  await edit("待上传");
  handle = (cmd,args) => {
    if (cmd === "save_db") throw Error("磁盘已满");
    return native(cmd,args);
  };
  assert.equal(await pushNow(), false);
  assert.equal(label.textContent, "同步记录保存失败");
  assert.equal(disk.prefs.sync.pendingUpload, true);
  handle = native;
  await pullCheck();
  await tick(900);
  assert.equal(label.textContent, "已同步");
  assert.equal(disk.prefs.sync.pendingUpload, false);
  assert.equal(disk.prefs.sync.baseHash, "upload1");
  assert.equal(uploads.length, 1);
});

test("已经同步过的云端清单消失时停止自动上传，保留本地修改", async () => {
  await pullCheck();
  await edit("本机编辑");
  cloud = null;
  await tick(3500);
  await pullCheck();
  assert.equal(label.textContent, "找不到云端清单");
  assert.equal(uploads.length, 0);
  assert.equal(disk.prefs.sync.pendingUpload, true);
});

test("首次使用无云端数据，离线保存的首份笔记可自动上传", async () => {
  Object.assign(sync, {baseHash:"", rev:0, basePages:0});
  cloud = null;
  await edit("我的第一篇");
  await pullCheck();
  await tick(900);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].title, "我的第一篇");
});

test("云端数据变动先合并，通知镜像刷新且不会误触发重复上传", async t => {
  t.mock.method(console, "error", () => {});
  const newer = local();
  newer.pages.p.title = "手机修改";
  cloud = report(newer);
  let mirrored = 0;
  on("sync-applied", () => { mirrored++; });
  await pullCheck();
  assert.equal(disk.pages.p.title, "手机修改");
  assert.equal(mirrored, 1);
  assert.equal(disk.prefs.sync.pendingUpload, false);
  await tick(900);
  await tick(3500);
  assert.equal(uploads.length, 0);
});

test("合并后待上传标记随合并结果原子保存，重启后仍可补传", async t => {
  t.mock.method(console, "error", () => {});
  await edit("本机修改");
  cloud = report(local());
  await applyPull(cloud);
  assert.equal(disk.prefs.sync.pendingUpload, true);
  assert.equal(disk.pages.p.title, "本机修改");
  S.db = structuredClone(disk);
  await pullCheck();
  await tick(900);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].args.baseHash, "next");
});

test("等待本地保存时切换账号，旧账号下载结果不能覆盖本机", async () => {
  S.db.pages.p.title = "编辑中";
  markDirty();
  handle = (cmd, args) => {
    if (cmd === "save_db") sync.davUser = "another";
    return native(cmd, args);
  };
  await assert.rejects(applyPull(report(local())), /同步设置已变化/);
  assert.equal(writes.length, 1);
  assert.equal(disk.pages.p.title, "编辑中");
  assert.equal(S.db.pages.p.title, "编辑中");
  assert.equal(sync.baseHash, "base");
});

test("下载写盘中保存同步设置，队列尾部不会把旧正文写回", async t => {
  t.mock.method(console, "error", () => {});
  const newer = local();
  newer.pages.p.title = "远端新稿";
  let metadata;
  handle = (cmd, args) => {
    if (cmd === "save_db" && args.syncPull) metadata = saveSyncMeta();
    return native(cmd, args);
  };
  await applyPull(report(newer));
  assert.equal(await metadata, true);
  assert.deepEqual(writes.map(d => d.pages.p.title), ["远端新稿", "远端新稿"]);
  assert.equal(disk.prefs.sync.baseHash, "next");
});

test("升级后按已有页面指纹找回上轮未上传的离线编辑", async () => {
  S.db.pages.p.title = "第四阶段离线修改";
  disk = structuredClone(S.db);
  assert.equal(sync.pendingUpload, undefined);
  await pullCheck();
  assert.equal(disk.prefs.sync.pendingUpload, true);
  await tick(900);
  assert.equal(uploads[0].title, "第四阶段离线修改");
  assert.equal(disk.prefs.sync.pendingUpload, false);
});

test("升级时发现基线页面缺失且没有删除记录，先拉回再核对", async t => {
  t.mock.method(console, "error", () => {});
  delete S.db.pages.p;
  sync.basePages = 0;
  await pullCheck();
  assert.equal(disk.pages.p.title, "原稿");
  assert.equal(uploads.length, 0);
});

test("升级检查不把浏览时间戳当作内容编辑", async () => {
  S.db.pages.p.updated = Date.now() + 600000;
  await pullCheck();
  assert.equal(disk.prefs.sync.pendingUpload, false);
  await tick(900);
  assert.equal(uploads.length, 0);
});

test("第五阶段升级取真实云端目录基线，只下载一次，不覆盖当前页面", async () => {
  delete sync.pageBase.tree;
  sync.pendingUpload = false;
  const remote = local();
  remote.notebooks[0].name = "原笔记本";
  S.db.notebooks[0].name = "本机名称";
  cloud = report(remote, "base", 3);
  let count = 0;
  handle = (cmd,args) => {
    if (cmd.endsWith("_pull")) count++;
    return native(cmd,args);
  };
  await pullCheck();
  await pullCheck();
  assert.equal(count,1);
  assert.equal(disk.prefs.sync.pageBase.tree.nodes["b:n"].name, "原笔记本");
  assert.equal(S.db.notebooks[0].name, "本机名称");
  assert.equal(uploads.length,0);
});
test("升级核对时云端版本改变，不能把新目录记进旧基线", async () => {
  delete sync.pageBase.tree;
  sync.pendingUpload = false;
  handle = (cmd,args) => cmd.endsWith("_pull") ? report(local(),"after",4) : native(cmd,args);
  await pullCheck();
  assert.equal(sync.pageBase.hash,"base");
  assert.equal(sync.pageBase.tree,undefined);
  assert.equal(uploads.length,0);
});

for (const provider of ["webdav", "cos"]) {
  test(provider + " 两端离线同页改正文，联网先合并、重启补传、另一端拉取后不再生成副本", async t => {
    t.mock.method(console, "error", () => {});
    const notices = [];
    const doc = globalThis.document;
    globalThis.document = { ...doc, createElement: () => ({}), querySelector: sel =>
      sel === "#toasts" ? { appendChild: el => notices.push(el.textContent) } : doc.querySelector(sel) };
    t.after(() => { globalThis.document = doc; });
    Object.assign(sync, {provider, bucket:"b", region:"r", id:"u", key:"dummy"});
    const phone = structuredClone(S.db);
    const body = text => [{id:"b", type:"text", html:text}];
    phone.pages.p.blocks = body("手机");
    S.db.pages.p.blocks = body("电脑");
    markDirty();
    await saveNow();
    cloud = report(phone, "phone", 3);
    await pushNow();
    assert.equal(uploads.length, 0);
    const check = db => {
      assert.deepEqual(db.pages.p.blocks, body("手机"));
      const ids = Object.keys(db.pages).filter(id => id !== "p");
      assert.equal(ids.length, 1);
      assert.deepEqual(db.pages[ids[0]].blocks, body("电脑"));
      assert.ok(db.notebooks[0].sections[0].pages.includes(ids[0]));
    };
    check(disk);
    assert.match(notices[0], /同步冲突副本/);
    assert.equal(disk.prefs.sync.pendingUpload, true);
    S.db = structuredClone(disk);
    await pullCheck();
    await tick(900);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].args.baseHash, "phone");
    check(JSON.parse(cloud.database));
    Object.assign(phone.prefs.sync, {device:"B", baseHash:"phone", pageBase:await pageBase(phone,"phone"), pendingUpload:false});
    S.db = phone;
    await pullCheck();
    check(disk);
    await pullCheck();
    await tick(900);
    assert.equal(uploads.length, 1);
    assert.equal(notices.length, 1);
    assert.equal(disk.prefs.sync.pendingUpload, false);
  });
}
