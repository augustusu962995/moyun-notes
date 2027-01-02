import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

// 使用真实的弹窗处理程序、保存队列与启动入口。原生凭据库和远端均为隔离的内存替身。
let disk, vault, calls, native, elements, timers;
const listeners = {};
function field() {
  return { value:"", checked:false, hidden:false, textContent:"", dataset:{}, style:{},
    classList:{toggle() {}}, querySelector: select, querySelectorAll:()=>[],
    addEventListener() {}, setAttribute() {}, scrollIntoView(){}, focus(){} };
}
function select(id) {
  if (!elements.has(id)) elements.set(id,field());
  return elements.get(id);
}
globalThis.window = {
  __TAURI__:{core:{invoke(cmd,args) { calls.push(cmd); return native(cmd,args); }}},
  addEventListener(event,cb){ listeners[event]=cb; },
};
globalThis.document = { querySelector:select, getElementById:select, hidden:false,
  addEventListener(event,cb){ listeners[event]=cb; } };
globalThis.sessionStorage = {getItem:()=>null,setItem(){},removeItem(){}};
const {S} = await import("../ui/js/store.js");
const {openSyncModal, initSync, pullCheck} = await import("../ui/js/sync.js");
const {closeModal} = await import("../ui/js/util.js");
const {loadDb} = await import("../ui/js/api.js");
const click = k => select('[data-k="'+k+'"]').onclick();
const toggle = enabled => {
  const box = select("#sync-enabled");
  box.checked = enabled;
  return box.onchange();
};
const sync = () => S.db.prefs.sync;
const blank = () => ({ notebooks:[], pages:{}, prefs:{} });
function bridge(cmd,args) {
  if (cmd === "save_db") {
    const db = JSON.parse(args.json);
    for (const key of ["key","davKey","e2eePass"]) {
      const s = db.prefs.sync;
      if (Object.hasOwn(s,key)) {
        if (s[key]) vault[key] = s[key];
        else delete vault[key];
        delete s[key];
      }
    }
    disk = db;
    return {};
  }
  if (cmd === "load_db") {
    const copy = structuredClone(disk);
    if (copy.prefs.sync) Object.assign(copy.prefs.sync, vault);
    return JSON.stringify(copy);
  }
  if (cmd.endsWith("_test")) {
    assert.equal(args.cfg.key, "dummy");
    return "ok";
  }
  if (cmd.endsWith("_check")) {
    assert.equal(args.cfg.key, "dummy");
    return null;
  }
  if (cmd === "app_version") return "1.3.90";
  throw Error("unexpected native call " + cmd);
}
function form(provider="webdav") {
  if (provider === "cos") S.db.prefs.sync = {provider, enabled:false, device:"dev1"};
  openSyncModal();
  select("#sync-dav-url").value = "https://example.invalid/dav/";
  select("#sync-dav-user").value = "test";
  select("#sync-dav-key").value = "dummy";
  select("#sync-bucket").value = "example";
  select("#sync-region").value = "region";
  select("#sync-id").value = "id";
  select("#sync-key").value = "dummy";
}
beforeEach(t => {
  disk = blank();
  vault = {};
  calls = [];
  native = bridge;
  elements = new Map();
  timers = new Map();
  Object.assign(S,{db:blank(), ws:{dir:"mock"}, dirty:false, saving:false, listeners:{}, migrating:false});
  t.mock.method(globalThis,"setInterval",(fn,ms)=>{timers.set(ms,fn);return ms;});
  t.mock.method(globalThis,"setTimeout",(fn,ms)=>{timers.set(ms,fn);return ms;});
  t.mock.method(globalThis,"clearTimeout",ms=>timers.delete(ms));
});
afterEach(()=>closeModal());
async function restart() {
  closeModal();
  elements = new Map();
  S.db = JSON.parse(await loadDb());
  S.listeners = {};
  calls.length = 0;
  initSync();
  await timers.get(1200)();
  await new Promise(resolve=>setImmediate(resolve));
}

for (const provider of ["webdav","cos"]) {
  test(provider+" 一次连接后重启自动核对，无需再次测试、填写或配对", async () => {
    form(provider);
    select("#e2ee-on").checked = true;
    select("#sync-e2ee-pass").value = "mock-pass";
    await click("connect");
    assert.equal(sync().enabled,true);
    assert.equal(disk.prefs.sync.enabled,true);
    assert.equal(disk.prefs.sync.provider,provider);
    assert.equal(JSON.stringify(disk).includes("dummy"),false);
    assert.equal(vault.e2eePass,"mock-pass");
    assert.equal(select("#sync-enabled").checked,true);
    await restart();
    assert.equal(sync().e2eePass,"mock-pass");
    assert.deepEqual(calls,[provider+"_check"]);
  });
}

test("仅测试不启用；测试后再勾选，关闭后可恢复", async () => {
  form();
  await click("test");
  assert.equal(sync().enabled,false);
  assert.equal(calls.includes("save_db"),false);
  await toggle(true);
  await restart();
  assert.equal(sync().enabled,true);
  assert.deepEqual(calls,["webdav_check"]);
});

test("失败的新连接不会替换旧账号及其本地凭据", async () => {
  form();
  await click("connect");
  select("#sync-dav-user").value = "other";
  select("#sync-dav-key").value = "bad";
  native = (cmd,args) => {
    if (cmd === "webdav_test") throw Error("denied");
    return bridge(cmd,args);
  };
  await click("connect");
  assert.equal(sync().davUser,"test");
  assert.equal(vault.davKey,"dummy");
  assert.equal(disk.prefs.sync.davUser,"test");
  assert.match(select("#sync-status").textContent,/denied/);
});

test("暂停后重启保持暂停，留空密码可重新启用", async () => {
  form();
  await click("connect");
  await toggle(false);
  await restart();
  assert.equal(sync().enabled,false);
  assert.equal(vault.davKey,"dummy");
  assert.deepEqual(calls,[]);
  openSyncModal();
  select("#sync-dav-url").value = sync().davUrl;
  select("#sync-dav-user").value = sync().davUser;
  await toggle(true);
  assert.equal(sync().enabled,true);
  assert.equal(vault.davKey,"dummy");
});

test("首次读取系统凭据失败，稍后恢复时只补密钥，不替换内存正文", async () => {
  form();
  await click("connect");
  let blocked = true;
  native = (cmd,args) => cmd === "load_db" && blocked ? JSON.stringify(disk) : bridge(cmd,args);
  await restart();
  assert.equal(sync().enabled,true);
  assert.equal(calls.includes("webdav_check"),false);
  S.db.pages.local = {title:"刚输入"};
  blocked = false;
  await timers.get(60000)();
  assert.equal(sync().davKey,"dummy");
  assert.equal(S.db.pages.local.title,"刚输入");
  assert.equal(calls.filter(c=>c==="webdav_check").length,1);
});

test("不同账号的凭据不会回填到当前配置", async () => {
  form();
  await click("connect");
  delete sync().davKey;
  sync().davUser = "other";
  calls.length = 0;
  await pullCheck();
  assert.equal(sync().davKey,undefined);
  assert.deepEqual(calls,["load_db"]);
});

test("明确清除的凭据不会被迟到的读取结果恢复", async () => {
  form();
  await click("connect");
  delete sync().davKey;
  let finish;
  native = cmd => new Promise(resolve=>{finish=()=>resolve(bridge(cmd));});
  const pending = pullCheck();
  sync().davKey = "";
  finish();
  await pending;
  assert.equal(sync().davKey,"");
});

test("写入失败时不显示已连接，不错误保留开启状态", async () => {
  form();
  native = (cmd,args) => {
    if (cmd==="save_db") throw Error("full");
    return bridge(cmd,args);
  };
  await click("connect");
  assert.equal(select("#sync-enabled").checked,false);
  assert.equal(sync().enabled,false);
  assert.equal(sync().davUser,"");
  assert.equal(calls.includes("webdav_check"),false);
  assert.match(select("#sync-status").textContent,/保存失败/);
});

test("连接验证中手动暂停，旧请求完成后不重新开启", async () => {
  form();
  let finish;
  native = (cmd,args) => cmd==="webdav_test" ? new Promise(resolve=>{finish=resolve;}) : bridge(cmd,args);
  const pending = toggle(true);
  await toggle(false);
  finish("ok");
  await pending;
  assert.equal(disk.prefs.sync.enabled,false);
  assert.equal(sync().enabled,false);
});

test("网络恢复后使用已保存的配置再次核对", async () => {
  form();
  await click("connect");
  let offline = true;
  native = (cmd,args) => {
    if (cmd==="webdav_check" && offline) throw Error("offline");
    return bridge(cmd,args);
  };
  await restart();
  assert.equal(sync().enabled,true);
  offline = false;
  listeners.online();
  await pullCheck();
  assert.deepEqual(calls,["webdav_check","webdav_check"]);
});

test("切换账号清除旧基线，保留笔记本地数据", async () => {
  form();
  await click("connect");
  sync().pageBase = {hash:"old"};
  sync().baseHash = "old";
  select("#sync-dav-user").value = "new";
  select("#sync-dav-key").value = "dummy";
  await click("connect");
  assert.equal(sync().davUser,"new");
  assert.equal(sync().pageBase,undefined);
  assert.equal(disk.prefs.sync.pageBase,undefined);
});

test("配对导入后自动记住连接，重开不需要配对文本", async () => {
  const { createPairing, packPairing } = await import("../ui/js/pairing.js");
  const pair = await createPairing({v:1,provider:"webdav",davUrl:"https://example.invalid/dav/",
    davUser:"mock-mail",davKey:"dummy",e2eeOn:true,e2eePass:"fake-pass"});
  openSyncModal();
  select("#pair-all-in").value = packPairing(pair.code,pair.blob);
  await click("pair-import");
  assert.equal(select("#pair-all-in").value,"");
  assert.equal(disk.prefs.sync.enabled,true);
  assert.equal(disk.prefs.sync.davUser,"mock-mail");
  await restart();
  assert.equal(sync().e2eePass,"fake-pass");
  assert.deepEqual(calls,["webdav_check"]);
});

test("旧版只保存 WebDAV 用户而未写 provider，也能自动恢复", async () => {
  disk.prefs.sync = {enabled:true,davUser:"test",davUrl:"https://example.invalid/dav/",device:"this"};
  vault.davKey = "dummy";
  await restart();
  assert.equal(sync().provider,"webdav");
  assert.deepEqual(calls,["webdav_check"]);
});

test("更换 WebDAV 地址不能沿用原应用密码", async () => {
  form();
  await click("connect");
  calls.length = 0;
  select("#sync-dav-url").value = "https://other.invalid/";
  await click("connect");
  assert.deepEqual(calls,[]);
  assert.equal(disk.prefs.sync.davUrl,"https://example.invalid/dav/");
  assert.match(select("#sync-status").textContent,/重新填写/);
});

test("恢复缺失的加密同步密码前，禁止退回明文同步", async () => {
  form();
  select("#e2ee-on").checked = true;
  select("#sync-e2ee-pass").value = "fake-pass";
  await click("connect");
  delete sync().e2eePass;
  delete vault.e2eePass;
  calls.length = 0;
  await pullCheck();
  assert.deepEqual(calls,["load_db"]);
  assert.equal(sync().enabled,true);
  vault.e2eePass = "fake-pass";
  await pullCheck();
  assert.equal(sync().e2eePass,"fake-pass");
  assert.deepEqual(calls,["load_db","load_db","webdav_check"]);
});

test("离线后切回前台立即重新核对，已暂停时不触发", async () => {
  form();
  await click("connect");
  native = (cmd,args) => {
    if (cmd==="webdav_check") throw Error("offline");
    return bridge(cmd,args);
  };
  await restart();
  native = bridge;
  calls.length = 0;
  listeners.visibilitychange();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,["webdav_check"]);
  sync().enabled = false;
  listeners.visibilitychange();
  listeners.online();
  await timers.get(60000)();
  assert.deepEqual(calls,["webdav_check"]);
});

const { bindCloseGuard } = await import("../ui/js/close-guard.js");
const { markDirty, scheduleSave } = await import("../ui/js/store.js");
const { saveSyncMeta, pushNow } = await import("../ui/js/sync.js");
function desktop() {
  let handle;
  const win = {
    closes:0, prevented:0,
    onCloseRequested(fn) { handle = fn; return Promise.resolve(); },
    request() { return handle({preventDefault:()=>win.prevented++}); },
    async destroy() { win.closes++; },
  };
  bindCloseGuard(win);
  return win;
}
const settle = () => new Promise(resolve=>setImmediate(resolve));

test("点连接后收起设置窗口，验证完成后仍保存并可重启", async () => {
  form();
  let done;
  native = (cmd,args) => cmd==="webdav_test" ? new Promise(resolve=>{done=resolve;}) : bridge(cmd,args);
  const pending = click("connect");
  closeModal();
  await settle();
  done("ok");
  await pending;
  assert.equal(disk.prefs.sync.enabled,true);
  await restart();
  assert.deepEqual(calls,["webdav_check"]);
});

test("设置验证途中退出桌面，等待写入和读回，连续关闭只执行一次", async () => {
  form();
  const win = desktop();
  let verified, loaded;
  native = (cmd,args) => {
    if (cmd==="webdav_test") return new Promise(resolve=>{verified=resolve;});
    if (cmd==="load_db") return new Promise(resolve=>{loaded=()=>resolve(bridge(cmd,args));});
    return bridge(cmd,args);
  };
  const connect = click("connect");
  const close = win.request();
  await win.request();
  assert.equal(win.prevented,2);
  assert.equal(win.closes,0);
  verified("ok");
  await settle();
  assert.equal(disk.prefs.sync.enabled,true);
  assert.equal(win.closes,0);
  loaded();
  await Promise.all([connect,close]);
  assert.equal(win.closes,1);
});

test("桌面退出只等连接保存，不等后续云端下载", async () => {
  form();
  const win = desktop();
  let finishCheck;
  native = (cmd,args) => cmd==="webdav_check"
    ? new Promise(resolve=>{finishCheck=resolve;}) : bridge(cmd,args);
  const pending = click("connect");
  const closing = win.request();
  await settle();
  assert.equal(win.closes,1);
  closeModal();
  await settle();
  finishCheck(null);
  await Promise.all([pending,closing]);
});

test("等待同步设置落盘时编辑正文，退出前最后一稿仍保存", async () => {
  form();
  const win = desktop();
  let resume;
  native = (cmd,args) => {
    if (cmd==="save_db" && !resume) return new Promise(resolve=>{resume=()=>resolve(bridge(cmd,args));});
    return bridge(cmd,args);
  };
  const meta = saveSyncMeta();
  await settle();
  const close = win.request();
  S.db.pages.latest = {title:"退出前输入"};
  markDirty();
  resume();
  await Promise.all([close,meta]);
  scheduleSave.flush();
  assert.equal(disk.pages.latest.title,"退出前输入");
  assert.equal(win.closes,1);
  assert.equal(S.dirty,false);
});

test("返回写入成功但凭据读回为空，阻止误报和退出，恢复后再自动核对", async () => {
  form();
  const win = desktop();
  let blocked = true;
  native = (cmd,args) => cmd==="load_db" && blocked ? JSON.stringify(disk) : bridge(cmd,args);
  const pending = click("connect");
  await Promise.all([pending,win.request()]);
  assert.equal(win.closes,0);
  assert.equal(win.prevented,1);
  assert.match(select("#sync-status").textContent,/未能确认/);
  assert.equal(calls.includes("webdav_check"),false);
  assert.equal(await pushNow(),false);
  blocked = false;
  await pullCheck();
  assert.equal(calls.filter(c=>c==="webdav_check").length,1);
});

test("暂停同步时立即退出，写盘失败保留窗口并提示", async () => {
  form();
  await click("connect");
  const win = desktop();
  native = (cmd,args) => {
    if (cmd==="save_db") throw Error("disk full");
    return bridge(cmd,args);
  };
  await Promise.all([toggle(false),win.request()]);
  assert.equal(win.closes,0);
  assert.match(select("#sync-status").textContent,/保存失败/);
});

test("重新打开弹窗后新请求优先，旧的测试回调不能改回上个账号", async () => {
  form();
  let finish;
  native = (cmd,args) => {
    if (cmd==="webdav_test" && !finish) return new Promise(resolve=>{finish=resolve;});
    return bridge(cmd,args);
  };
  const old = click("connect");
  closeModal();
  await settle();
  elements = new Map();
  form();
  select("#sync-dav-user").value = "new";
  await click("connect");
  finish("ok");
  await old;
  assert.equal(disk.prefs.sync.davUser,"new");
  assert.equal(sync().davUser,"new");
});

test("仅测试连接不阻塞退出、不写入设置", async () => {
  form();
  const win = desktop();
  let finish;
  native = () => new Promise(resolve=>{finish=resolve;});
  const testing = click("test");
  await win.request();
  assert.equal(win.prevented,1);
  assert.equal(win.closes,1);
  finish("ok");
  await testing;
  assert.equal(disk.prefs.sync,undefined);
});

test("写入中的账号不允许提前推送或拉取，回读后恢复", async () => {
  form();
  let finish;
  native = (cmd,args) => cmd === "save_db"
    ? new Promise(resolve=>{finish=()=>resolve(bridge(cmd,args));}) : bridge(cmd,args);
  const job = click("connect");
  await settle();
  assert.equal(await pushNow(),false);
  await pullCheck();
  assert.equal(calls.includes("webdav_check"),false);
  assert.equal(calls.includes("load_db"),false);
  finish();
  await job;
  assert.equal(calls.includes("webdav_check"),true);
});

test("配对解密期间关闭再打开设置，不把旧凭据填到新窗口", async () => {
  const { createPairing, packPairing } = await import("../ui/js/pairing.js");
  const pair = await createPairing({v:1,provider:"webdav",davUrl:"https://example.invalid/dav/",
    davUser:"mock-mail",davKey:"dummy",e2eeOn:true,e2eePass:"fake-pass"});
  openSyncModal();
  select("#pair-all-in").value = packPairing(pair.code,pair.blob);
  const job = click("pair-import");
  closeModal();
  elements = new Map();
  openSyncModal();
  await job;
  assert.equal(select("#sync-dav-key").value,"");
  assert.equal(select("#sync-e2ee-pass").value,"");
  assert.equal(calls.includes("save_db"),false);
});

test("加密密码首尾空格按本机存储规则处理", async () => {
  form();
  select("#e2ee-on").checked = true;
  select("#sync-e2ee-pass").value = "  mock-pass  ";
  await click("connect");
  assert.equal(vault.e2eePass,"mock-pass");
  await restart();
  assert.equal(sync().e2eePass,"mock-pass");
  assert.deepEqual(calls,["webdav_check"]);
});

// 以真实主窗口权限驱动模拟。此前的 desktop() 只统计 close 调用，
// 没有覆盖 Tauri 2 在事件未被取消时还要执行 destroy 的行为。
async function tauriCloseWindow(notify) {
  S.db.prefs.sync = {enabled:false};
  const {readFile} = await import("node:fs/promises");
  const read = async path => JSON.parse(await readFile(new URL("../src-tauri/" + path, import.meta.url),"utf8"));
  const conf = await read("tauri.conf.json");
  const cap = await read("capabilities/default.json");
  assert.ok(conf.app.windows.some(w => w.label === "main"));
  assert.ok(cap.windows.includes("main"));
  const permissions = new Set(cap.permissions.map(p => typeof p === "string" ? p : p.identifier));
  function requirePermission(name) {
    const id = "core:window:allow-" + name;
    assert.ok(permissions.has(id), "主窗口缺少 " + id);
    assert.ok(!permissions.has("core:window:deny-" + name));
  }
  requirePermission("close");
  requirePermission("destroy");
  let handler;
  const actions = [];
  const win = {
    actions,
    async onCloseRequested(fn) { handler=fn; },
    async request() {
      let prevented=false;
      await handler({preventDefault(){prevented=true;}});
      if (!prevented) {
        requirePermission("destroy");
        actions.push("destroy");
      }
    },
    async destroy() {
      requirePermission("destroy");
      actions.push("destroy");
    },
    async close() {
      requirePermission("close");
      actions.push("close");
      assert.ok(actions.length < 4, "反复请求关闭");
      await win.request();
    }
  };
  await bindCloseGuard(win, notify);
  return win;
}

test("Tauri 主窗口无待写入内容时正常销毁", async ()=>{
  const win=await tauriCloseWindow();
  await win.request();
  assert.deepEqual(win.actions,["destroy"]);
});

test("Tauri 退出时保留最后一稿，连续关闭只销毁一次", async ()=>{
  const win=await tauriCloseWindow();
  let finish;
  native=(cmd,args)=>cmd==="save_db"
    ? new Promise(resolve=>{finish=()=>resolve(bridge(cmd,args));}) : bridge(cmd,args);
  S.db.pages.last={title:"最后一稿"};
  markDirty();
  const closing=win.request();
  await settle();
  await win.request();
  assert.deepEqual(win.actions,[]);
  finish();
  await closing;
  assert.equal(disk.pages.last.title,"最后一稿");
  assert.deepEqual(win.actions,["destroy"]);
});

test("Tauri 写盘失败不销毁窗口，修复后再次退出成功", async ()=>{
  const win=await tauriCloseWindow();
  native=(cmd,args)=>{
    if (cmd==="save_db") throw Error("模拟写入失败");
    return bridge(cmd,args);
  };
  markDirty();
  await win.request();
  assert.deepEqual(win.actions,[]);
  assert.equal(S.dirty,true);
  native=bridge;
  await win.request();
  assert.deepEqual(win.actions,["destroy"]);
});

test("系统拒绝销毁时提示错误，随后可再次退出", async t=>{
  const notices=[];
  const win=await tauriCloseWindow(msg=>notices.push(msg));
  const destroy=win.destroy;
  t.mock.method(console,"warn",()=>{});
  win.destroy=async()=>{throw Error("denied");};
  await win.request();
  assert.match(notices[0],/关闭失败/);
  assert.deepEqual(win.actions,[]);
  win.destroy=destroy;
  await win.request();
  assert.deepEqual(win.actions,["destroy"]);
});

test("原生销毁尚未返回时重复关窗也只调用一次",async ()=>{
  const win=await tauriCloseWindow();
  let finish;
  win.destroy=()=>new Promise(resolve=>{win.actions.push("destroy");finish=resolve;});
  const first=win.request();
  await win.request();
  finish();
  await first;
  assert.deepEqual(win.actions,["destroy"]);
});
