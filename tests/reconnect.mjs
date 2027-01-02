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
