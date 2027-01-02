import test, {beforeEach} from "node:test";
import assert from "node:assert/strict";

let replies, calls, current, notices, download, install, write;
const values = new Map();
globalThis.localStorage = {
  getItem:k=>values.get(k) ?? null, setItem:(k,v)=>values.set(k,v), removeItem:k=>values.delete(k),
};
globalThis.window = {addEventListener(){}, __TAURI__:{core:{invoke(cmd, args) {
  if (cmd === "save_db") return write(JSON.parse(args.json));
  if (cmd === "app_version") return current;
  if (cmd === "download_update") return download(args);
  if (cmd === "apply_update") return install(args);
  assert.equal(cmd,"check_update");
  calls.push(args.source);
  return replies.get(args.source)();
}}}};
globalThis.document = {addEventListener(){}, createElement:()=>({style:{},remove(){}}),
  querySelector:()=>({appendChild:el=>notices.push(el.textContent)})};
const U = await import("../ui/js/update.js");
const [api,raw] = U.DEFAULT_UPDATE_URLS;
const offer = (version,hash="a") => ({version,current,file:{
  url:"https://example.invalid/test.exe",size:101,sha256:hash.repeat(64)}});
const fail = ()=>{ throw Error("offline"); };
beforeEach(()=>{
  current="1.3.89"; calls=[]; notices=[]; values.clear();
  replies=new Map([[api,()=>null],[raw,()=>null]]);
});
test("主入口暂未更新，另一个入口可发现新版",async()=>{
  replies.set(raw,()=>offer("1.3.90"));
  assert.equal((await U.checkUpdateAny()).version,"1.3.90");
});
test("两个入口都提供升级时，按数字选新版本",async()=>{
  replies.set(api,()=>offer("1.3.99"));
  replies.set(raw,()=>offer("1.3.100"));
  assert.equal((await U.checkUpdateAny()).version,"1.3.100");
});
test("网络失败不遮住另一端的新包",async()=>{
  replies.set(api,()=>offer("1.3.90")); replies.set(raw,fail);
  assert.equal((await U.checkUpdateAny()).version,"1.3.90");
});
test("同版本不同校验值阻止下载",async()=>{
  replies.set(api,()=>offer("1.3.90")); replies.set(raw,()=>offer("1.3.90","b"));
  await assert.rejects(U.checkUpdateAny(),/校验信息不一致/);
});
test("相同哈希忽略大小写，选择首选入口",async()=>{
  const first=offer("1.3.90");
  replies.set(api,()=>first); replies.set(raw,()=>offer("1.3.90","A"));
  assert.equal(await U.checkUpdateAny(),first);
});
test("缺少有效校验值的清单不会抢占正常入口",async()=>{
  replies.set(api,()=>offer("1.3.91","")); replies.set(raw,()=>offer("1.3.90"));
  assert.equal((await U.checkUpdateAny()).version,"1.3.90");
});
test("手动和自动检查共享进行中的请求，下次重新查询",async()=>{
  await Promise.all([U.checkUpdateAny(),U.checkUpdateAny()]);
  assert.deepEqual(calls,[api,raw]);
  await U.checkUpdateAny();
  assert.equal(calls.length,4);
});
test("自定义渠道成功时保持优先级，失败后回退",async()=>{
  const custom="https://gitee.com/one1eno/inknote/raw/master/update/test.json";
  U.setUpdateUrl(custom);
  replies.set(custom,()=>null); replies.set(raw,()=>offer("1.3.90"));
  assert.equal(await U.checkUpdateAny(),null);
  assert.deepEqual(calls,[custom]);
  replies.set(custom,fail);
  assert.equal((await U.checkUpdateAny()).version,"1.3.90");
});
test("入口无响应时限制等待时间，释放请求后可重试",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  replies.set(api,()=>new Promise(()=>{})); replies.set(raw,()=>offer("1.3.90"));
  const result=U.checkUpdateAny();
  t.mock.timers.tick(12000);
  assert.equal((await result).version,"1.3.90");
  replies.set(api,()=>offer("1.3.91"));
  assert.equal((await U.checkUpdateAny()).version,"1.3.91");
});
test("手动检查区分两个入口均无新版、部分失败和完全离线",async t=>{
  t.mock.timers.enable({apis:["setTimeout"]});
  await U.checkForUpdate(true);
  replies.set(api,fail);
  await U.checkForUpdate(true);
  replies.set(raw,fail);
  // 两个入口都离线时，只有本地已是内置版本，才应提示无法连接。
  const { BUILTIN_MANIFEST } = await import("../ui/js/builtin-update.js");
  current = BUILTIN_MANIFEST.version;
  await U.checkForUpdate(true);
  assert.match(notices[0],/1.3.89，暂未发现/);
  assert.match(notices[1],/部分更新源/);
  assert.match(notices[2],/无法连接更新服务器/);
});
test("完全离线时本机版本未知，不展示可能过期的内置包",async()=>{
  replies.set(api,fail); replies.set(raw,fail); current="";
  assert.equal(await U.checkUpdateAny(),null);
  current="1.3.70";
  assert.equal((await U.checkUpdateAny()).fromBuiltin,true);
  const { BUILTIN_MANIFEST } = await import("../ui/js/builtin-update.js");
  current="1.3.89";
  const offline = await U.checkUpdateAny();
  assert.equal(offline.fromBuiltin,true);
  assert.equal(offline.version,BUILTIN_MANIFEST.version);
  assert.deepEqual(offline.file,BUILTIN_MANIFEST.files.windows);
});

const readyKey = "inknote.updateReady";
const cached = () => JSON.parse(values.get(readyKey) || "null");
function screen(t) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const nodes = new Map();
  const make = () => ({style:{},classList:{add(){},toggle(){}},remove(){},
    querySelector:get,appendChild(){},before(el){nodes.set("install",el);}});
  function get(id) {
    if (!nodes.has(id)) nodes.set(id,make());
    return nodes.get(id);
  }
  t.mock.method(document,"querySelector",get);
  t.mock.method(document,"createElement",make);
  document.getElementById=get;
  get("#toasts").appendChild=el=>notices.push(el.textContent);
  download=()=>"/mock/update.exe";
  install=()=>true;
  replies.set(api,()=>offer("1.3.90"));
  return get;
}
test("旧包已下载时继续检查并获取更高版本",async t=>{
  screen(t);
  await U.silentDownload(offer("1.3.90"));
  replies.set(raw,()=>offer("1.3.91"));
  await U.autoUpdate();
  assert.equal(cached().version,"1.3.91");
});
test("本机已升级，工具栏不安装残留的旧包",async t=>{
  screen(t);
  await U.silentDownload(offer("1.3.90"));
  current="1.3.91";
  replies.set(api,()=>null);
  let called=0;
  install=()=>called++;
  await U.updateButtonClick();
  assert.equal(called,0);
  assert.equal(cached(),null);
});
test("手动与静默下载共用一次请求，下载期间不允许安装或覆盖",async t=>{
  const get=screen(t);
  let count=0, finish;
  download=()=>new Promise(resolve=>{count++;finish=resolve;});
  const job=U.silentDownload(offer("1.3.90"));
  await U.checkForUpdate(true);
  const manual=get('[data-k="dl"]').onclick();
  assert.equal(await U.silentDownload(offer("1.3.91")),false);
  await U.updateButtonClick();
  assert.match(notices.at(-1),/正在下载/);
  finish("/mock/update.exe");
  await Promise.all([job,manual]);
  assert.equal(count,1);
  assert.equal(cached().version,"1.3.90");
  assert.equal(typeof get("install").onclick,"function");
});
test("已关闭的下载弹窗不被回调改写，下次仍可安装",async t=>{
  const get=screen(t);
  await U.checkForUpdate(true);
  const job=get('[data-k="dl"]').onclick();
  get("#modal-overlay").hidden=true;
  await job;
  assert.equal(get("install").onclick,undefined);
  assert.equal(cached().version,"1.3.90");
  await U.checkForUpdate(true);
  assert.equal(typeof get('[data-k="go"]').onclick,"function");
});
test("手动下载后安装失败，清除无效路径，可直接重新下载",async t=>{
  const get=screen(t);
  await U.checkForUpdate(true);
  await get('[data-k="dl"]').onclick();
  install=()=>{throw Error("missing");};
  await get("install").onclick();
  assert.equal(cached(),null);
  assert.equal(get("#upd-dl").textContent,"重新下载");
  await get('[data-k="dl"]').onclick();
  assert.equal(cached().version,"1.3.90");
});
test("更新包替换失败后没有可安装的旧记录",async t=>{
  screen(t);
  await U.silentDownload(offer("1.3.90"));
  download=fail;
  assert.equal(await U.silentDownload(offer("1.3.91")),false);
  assert.equal(cached(),null);
});
test("重复点击安装仅调用一次原生安装",async t=>{
  screen(t);
  await U.silentDownload(offer("1.3.90"));
  let count=0;
  install=()=>count++;
  await Promise.all([U.updateButtonClick(),U.updateButtonClick()]);
  assert.equal(count,1);
});
test("同版本清单校验值改变，已下载记录失效",async t=>{
  const get=screen(t);
  await U.silentDownload(offer("1.3.90"));
  replies.set(api,()=>offer("1.3.90","b"));
  await U.checkForUpdate(true);
  assert.equal(cached(),null);
  assert.equal(typeof get('[data-k="dl"]').onclick,"function");
});
test("两个入口校验冲突时撤销该版本的缓存安装入口",async t=>{
  screen(t);
  await U.silentDownload(offer("1.3.90"));
  replies.set(raw,()=>offer("1.3.90","b"));
  await U.checkForUpdate(true);
  assert.equal(cached(),null);
  assert.match(notices.at(-1),/校验信息不一致/);
});
test("下载过程中出现校验冲突，晚到的成功回调不会重新开放安装",async t=>{
  screen(t);
  let finish;
  download=()=>new Promise(resolve=>{finish=resolve;});
  const job=U.silentDownload(offer("1.3.90"));
  replies.set(raw,()=>offer("1.3.90","b"));
  await U.checkForUpdate(true);
  finish("/mock/update.exe");
  assert.equal(await job,false);
  assert.equal(cached(),null);
});

const {S, markDirty, saveNow} = await import("../ui/js/store.js");
const {holdForClose} = await import("../ui/js/close-guard.js");
async function prepareInstall(t) {
  const get=screen(t);
  Object.assign(S,{db:{pages:{},prefs:{}},dirty:false,saving:false,migrating:false,listeners:{}});
  await U.silentDownload(offer("1.3.90"));
  const log=[];
  write=db=>log.push(db.text);
  install=()=>log.push("install");
  return {get,log};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test("未到自动保存时间点击安装，正文先落盘",async t=>{
  const {log}=await prepareInstall(t);
  S.db.text="草稿";
  markDirty();
  await U.updateButtonClick();
  assert.deepEqual(log,["草稿","install"]);
  assert.equal(S.dirty,false);
});

test("写入途中继续编辑和保存设置，最后一稿与设置均完成后安装",async t=>{
  const {log}=await prepareInstall(t);
  let finish, settings;
  write=db=>{
    log.push(db.text);
    if (log.length===1) return new Promise(resolve=>{finish=resolve;});
  };
  S.db.text="初稿";
  markDirty();
  const job=U.updateButtonClick();
  await settle();
  S.db.text="终稿";
  markDirty();
  holdForClose(new Promise(resolve=>{settings=resolve;}));
  finish();
  await settle();
  assert.deepEqual(log,["初稿","终稿"]);
  settings(true);
  await job;
  assert.deepEqual(log,["初稿","终稿","install"]);
});

test("正文保存失败保留待安装包和未保存状态，原按钮可直接重试",async t=>{
  const {get,log}=await prepareInstall(t);
  await U.checkForUpdate(true);
  const go=get('[data-k="go"]');
  markDirty();
  write=fail;
  await go.onclick();
  assert.deepEqual(log,[]);
  assert.equal(S.dirty,true);
  assert.equal(go.textContent,"重试安装");
  assert.equal(cached().version,"1.3.90");
  assert.equal(values.has("inknote.updateFailed"),false);
  write=()=>log.push("saved");
  await go.onclick();
  assert.deepEqual(log,["saved","install"]);
});

test("设置保存立即失败时取消本次安装，保留更新记录",async t=>{
  const {log}=await prepareInstall(t);
  holdForClose(Promise.resolve(false));
  await U.updateButtonClick();
  assert.deepEqual(log,[]);
  assert.match(notices.at(-1),/暂停安装/);
  assert.equal(cached().version,"1.3.90");
});

test("显式保存刚入队尚未设置 saving 时也必须等待",async t=>{
  const {log}=await prepareInstall(t);
  let finish;
  write=()=>new Promise(resolve=>{finish=resolve;});
  const saving=saveNow();
  assert.equal(S.saving,false);
  const job=U.updateButtonClick();
  await settle();
  assert.deepEqual(log,[]);
  finish();
  await Promise.all([saving,job]);
  assert.deepEqual(log,["install"]);
});

test("迁移进行中不调起安装器，迁移完成后允许安装",async t=>{
  const {log}=await prepareInstall(t);
  S.migrating=true;
  await U.updateButtonClick();
  assert.deepEqual(log,[]);
  S.migrating=false;
  await U.updateButtonClick();
  assert.deepEqual(log,["install"]);
});

test("等待保存期间安装包记录被替换，拒绝使用旧指令",async t=>{
  const {log}=await prepareInstall(t);
  let finish;
  holdForClose(new Promise(resolve=>{finish=resolve;}));
  const job=U.updateButtonClick();
  await settle();
  values.set(readyKey,JSON.stringify({...cached(),version:"1.3.91"}));
  finish(true);
  await job;
  assert.deepEqual(log,[]);
  assert.equal(cached().version,"1.3.91");
});

test("正文慢写入期间设置快速失败，不能漏掉已经结束的失败操作",async t=>{
  const {log}=await prepareInstall(t);
  let finish;
  write=()=>new Promise(resolve=>{finish=resolve;});
  markDirty();
  const job=U.updateButtonClick();
  await settle();
  holdForClose(Promise.reject(Error("settings")));
  await settle();
  finish();
  await job;
  assert.deepEqual(log,[]);
  assert.equal(cached().version,"1.3.90");
  await U.updateButtonClick();
  assert.deepEqual(log,["install"]);
});

test("下载完成页遇到设置保存失败，恢复安装按钮而非要求重新下载",async t=>{
  const {get,log}=await prepareInstall(t);
  replies.set(api,()=>offer("1.3.91"));
  await U.checkForUpdate(true);
  await get('[data-k="dl"]').onclick();
  const go=get("install");
  holdForClose(Promise.resolve(false));
  await go.onclick();
  assert.equal(go.textContent,"重试安装");
  assert.equal(go.disabled,false);
  assert.deepEqual(log,[]);
  await go.onclick();
  assert.deepEqual(log,["install"]);
});
