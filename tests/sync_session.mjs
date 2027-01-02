import test, { beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { pageBase } from "../ui/js/sync-merge.js";

let calls, handle;
globalThis.window = { __TAURI__: { core: { invoke(command, args) {
  calls.push([command, args]);
  return handle(command, args);
} } } };
globalThis.document = { activeElement:null, addEventListener(){}, querySelector:()=>null };
globalThis.sessionStorage = { getItem:()=>null, setItem(){} };
const { S, markDirty, scheduleSave, trashNotebook, restoreNotebook } = await import("../ui/js/store.js");
const { pushNow, applyPull } = await import("../ui/js/sync.js");

function db(text) {
  return { pages:{ p:{id:"p",title:text,blocks:[],children:[],sectionId:"s",notebookId:"n"} },
    notebooks:[{id:"n",sections:[{id:"s",pages:["p"]}]}], trashed:[],
    prefs:{theme:"dark",sync:{enabled:true,device:"desktop",provider:"webdav",davUrl:"stub",davUser:"user",davKey:"dummy"}} };
}
function snapshot(text) {
  const body = db(text);
  delete body.prefs;
  return {database:JSON.stringify(body),hash:"remote",rev:3};
}
beforeEach(async () => {
  calls = [];
  S.ws = {dir:"mock"};
  S.db = db("base");
  S.db.prefs.sync.baseHash = "before";
  S.db.prefs.sync.pageBase = await pageBase(S.db,"before");
  S.pageId = "p";
  S.dirty = S.saving = false;
  handle = command => { assert.equal(command,"save_db"); };
});
afterEach(() => {
  S.dirty = false;
  scheduleSave.flush();
});

test("download commits once with native backup and preserves local preferences", async t => {
  // The UI renderer requires a browser; exercise the actual bridge and state transitions here.
  t.mock.method(console,"error",()=>{});
  await applyPull(snapshot("new"));
  assert.deepEqual(calls.map(c => c[0]),["save_db"]);
  assert.equal(calls[0][1].syncPull,true);
  assert.equal(JSON.parse(calls[0][1].json).pages.p.title,"new");
  assert.equal(S.db.pages.p.title,"new");
  assert.equal(S.db.prefs.sync.davKey,"dummy");
  assert.equal(S.db.prefs.sync.pageBase.hash,"remote");
});

test("failed native save does not advance the baseline or replace memory", async () => {
  handle = () => { throw Error("out of space"); };
  await assert.rejects(applyPull(snapshot("remote")), /out of space/);
  assert.equal(S.db.pages.p.title,"base");
  assert.equal(S.db.prefs.sync.baseHash,"before");
});

test("edit while native write is pending remains available and persisted", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  handle = (cmd, args) => {
    if (args.syncPull) {
      S.db.pages.p.title = "typed during sync";
      markDirty();
    }
  };
  await assert.rejects(applyPull(snapshot("remote")),/新修改/);
  const writes = calls.filter(c => c[0] === "save_db");
  assert.equal(JSON.parse(writes.at(-1)[1].json).pages.p.title,"typed during sync");
  assert.equal(S.db.pages.p.title,"typed during sync");
  assert.equal(S.db.prefs.sync.baseHash,"before");
});

for (const provider of ["webdav","cos"]) {
  test(provider + " records the exact uploaded snapshot even if memory later changes", async () => {
    Object.assign(S.db.prefs.sync,{provider,bucket:"b",region:"r",id:"u",key:"dummy"});
    handle = cmd => {
      if (cmd === provider+"_check") return {hash:"before",rev:2};
      if (cmd === provider+"_push") {
        S.db.pages.p.title = "newer";
        return snapshot("base");
      }
      assert.equal(cmd,"save_db");
    };
    assert.equal(await pushNow(),true);
    assert.equal(S.db.pages.p.title,"newer");
    assert.deepEqual(S.db.prefs.sync.pageBase,await pageBase(db("base"),"remote"));
    assert.equal(calls.filter(c => c[0] === provider+"_push").length,1);
  });
}

test("first contact never overwrites an existing hashed cloud snapshot", async () => {
  delete S.db.prefs.sync.baseHash;
  handle = cmd => {
    if (cmd === "webdav_check") return {hash:"already-there",rev:2};
    throw Error("offline");
  };
  assert.equal(await pushNow(),false);
  assert.deepEqual(calls.map(c=>c[0]),["webdav_check","webdav_pull"]);
});

test("trashing a notebook and restoring it includes descendant pages", () => {
  S.db.pages.p.children=["child"];
  S.db.pages.child={id:"child",parentId:"p",sectionId:"s",notebookId:"n",children:[]};
  trashNotebook("n");
  assert.deepEqual(S.db.pages,{});
  assert.ok(S.db.trashed[0].pages.child);
  restoreNotebook(0);
  assert.equal(S.db.pages.child.parentId,"p");
});
