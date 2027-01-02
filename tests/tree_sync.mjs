import test from "node:test";
import assert from "node:assert/strict";
import { pageBase, mergeWorkspace } from "../ui/js/sync-merge.js";
globalThis.window = {};
const { S, movePageTo, moveSectionTo, scheduleSave } = await import("../ui/js/store.js");

function fixture() {
  const page = (id, parentId, children = []) => ({
    id, sectionId: "s", notebookId: "a", parentId, children, title: "页面" + id, blocks: [],
  });
  return {
    prefs: {sync: {}}, trashed: [],
    notebooks: [
      { id: "a", name: "工作", color: "red", sections: [
        {id: "s", name: "项目", pages: ["p", "q", "r"], children: [{id: "x", name: "子分区", pages: []}]},
        {id: "t", name: "资料", pages: []},
      ] },
      { id: "b", name: "家庭", sections: [{id: "u", name: "生活", pages: []}] },
    ],
    pages: {p: page("p", null, ["c","d"]), q: page("q",null), r: page("r",null),
      c: page("c","p",["e"]), d: page("d","p"), e: page("e","c")},
  };
}
async function pair() {
  const local = fixture(), cloud = fixture();
  local.prefs.sync = {baseHash:"old", pageBase: await pageBase(cloud, "old")};
  return [local,cloud];
}
const merge = (l,r) => mergeWorkspace(l,r,"new");
function open(db) {
  Object.assign(S, {db, pageId:"e", notebookId:"a", sectionId:"s", listeners:{}, dirty:false});
}
test.afterEach(() => { S.dirty = false; scheduleSave.flush(); });

test("电脑修改目录名，手机改颜色和正文，合并后两边都保留", async () => {
  const [l,r] = await pair();
  l.notebooks[0].name = "本周工作";
  l.notebooks[0].sections[0].children[0].name = "会议";
  r.notebooks[0].color = "blue";
  r.pages.c.title = "手机正文";
  const {db,needsPush} = await merge(l,r);
  assert.equal(db.notebooks[0].name, "本周工作");
  assert.equal(db.notebooks[0].color, "blue");
  assert.equal(db.notebooks[0].sections[0].children[0].name, "会议");
  assert.equal(db.pages.c.title, "手机正文");
  assert.equal(needsPush,true);
  assert.deepEqual(db.prefs.sync.pageBase, await pageBase(r, "new"));
  assert.equal((await merge(db,db)).needsPush,false);
});
test("两端新增的空笔记本与空分区都可看见", async () => {
  const [l,r] = await pair();
  l.notebooks.push({id:"new",name:"备忘",sections:[]});
  l.notebooks[0].sections.push({id:"empty",name:"临时",pages:[]});
  r.notebooks[0].sections.push({id:"another",name:"新建",pages:[]});
  const {db,needsPush} = await merge(l,r);
  assert.deepEqual(db.notebooks.map(n=>n.id),["a","b","new"]);
  assert.deepEqual(db.notebooks[0].sections.map(s=>s.id).sort(),["another","empty","s","t"]);
  assert.equal(needsPush,true);
});
test("一端删空分区，另一端改其他页，已删分区不复活", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections.pop();
  r.pages.r.title = "新标题";
  const {db,needsPush} = await merge(l,r);
  assert.equal(db.notebooks[0].sections.length,1);
  assert.equal(needsPush,true);
});
test("笔记本、分区、页面、子页的手动排序与远端正文修改共存", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections[0].pages.reverse();
  l.notebooks[0].sections.reverse();
  l.notebooks.reverse();
  l.pages.p.children.reverse();
  r.pages.p.title = "新标题";
  const {db,needsPush} = await merge(l,r);
  assert.deepEqual(db.notebooks.map(n=>n.id),["b","a"]);
  assert.deepEqual(db.notebooks[1].sections.map(s=>s.id),["t","s"]);
  assert.deepEqual(db.notebooks[1].sections[1].pages,["r","q","p"]);
  assert.deepEqual(db.pages.p.children,["d","c"]);
  assert.equal(db.pages.p.title,"新标题");
  assert.equal(needsPush,true);
});
test("一端跨本移动整个分区，另一端编辑深层子页，不生成伪冲突", async () => {
  const [l,r] = await pair();
  open(l);
  assert.equal(moveSectionTo("s","u","child"),true);
  assert.equal(l.pages.e.notebookId,"b");
  assert.equal(S.notebookId,"b");
  r.pages.e.title = "更新";
  const {db,conflicts,needsPush} = await merge(l,r);
  assert.equal(db.notebooks[1].sections[0].children[0].id,"s");
  assert.equal(db.pages.e.notebookId,"b");
  assert.equal(db.pages.e.title,"更新");
  assert.deepEqual(conflicts,[]);
  assert.equal(needsPush,true);
});
test("拖动页面到自己的下级之前、之后或内部均不允许，数据不变", () => {
  open(fixture());
  const snapshot = structuredClone(S.db);
  for (const mode of ["before", "after", "child"]) {
    assert.equal(movePageTo("p","e",mode),false);
    assert.deepEqual(S.db,snapshot);
  }
  assert.equal(S.dirty,false);
});
test("父分区不能拖到后代旁边或内部", () => {
  open(fixture());
  const before = structuredClone(S.db);
  for (const mode of ["after","before","child"]) {
    assert.equal(moveSectionTo("s","x",mode),false);
    assert.deepEqual(S.db,before);
  }
});
test("子页升为同级页面时，其子树仍可见", () => {
  open(fixture());
  assert.equal(movePageTo("c","p","after"),true);
  assert.deepEqual(S.db.notebooks[0].sections[0].pages,["p","c","q","r"]);
  assert.equal(S.db.pages.c.parentId,null);
  assert.equal(S.db.pages.e.parentId,"c");
});
test("两端对同一分区改成不同名字时停止合并，保留原始输入", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections[0].name = "电脑";
  r.notebooks[0].sections[0].name = "手机";
  const before = JSON.stringify([l,r]);
  await assert.rejects(merge(l,r),/名称/);
  assert.equal(JSON.stringify([l,r]),before);
});

test("跨笔记本拖动父页，孙页与当前选中位置一起移动，另一端正文仍保留", async () => {
  const [l,r] = await pair();
  for (const db of [l,r]) {
    db.pages.z = { id:"z", title:"目标", notebookId:"b", sectionId:"u", blocks:[], children:[], parentId:null };
    db.notebooks[1].sections[0].pages.push("z");
  }
  open(l);
  assert.equal(movePageTo("p","z","child"),true);
  assert.deepEqual([S.sectionId,S.notebookId],["u","b"]);
  r.pages.e.title = "手机新内容";
  const {db,conflicts} = await merge(l,r);
  assert.deepEqual(conflicts,[]);
  assert.deepEqual(db.pages.z.children,["p"]);
  for (const id of ["p","c","d","e"]) {
    assert.equal(db.pages[id].sectionId,"u");
    assert.equal(db.pages[id].notebookId,"b");
  }
  assert.equal(db.pages.e.title,"手机新内容");
});

test("不同设备分别把两个分区拖到对方里面，合并前检测闭环", async () => {
  const [l,r] = await pair();
  open(l);
  assert.ok(moveSectionTo("s","t","child"));
  open(r);
  assert.ok(moveSectionTo("t","s","child"));
  await assert.rejects(merge(l,r), /分区层级循环/);
});

test("删除过的空笔记本可以在一端恢复，另一端旧回收站记录不再生效", async () => {
  const r = fixture();
  r.trashed.push({kind:"notebook",notebook:r.notebooks.pop(),pages:{}});
  const l = structuredClone(r);
  l.prefs.sync = {baseHash:"old", pageBase:await pageBase(r,"old")};
  l.notebooks.push(l.trashed.pop().notebook);
  const {db,needsPush} = await merge(l,r);
  assert.deepEqual(db.notebooks.map(n=>n.id),["a","b"]);
  assert.deepEqual(db.trashed,[]);
  assert.equal(needsPush,true);
});

test("两端在不同位置插入新条目，排序不重不漏，重试收敛", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections.unshift({id:"left",name:"L",pages:[]});
  r.notebooks[0].sections.splice(1,0,{id:"right",name:"R",pages:[]});
  const first = await merge(l,r);
  const ids = db => db.notebooks[0].sections.map(s=>s.id);
  assert.deepEqual(ids(first.db),["left","s","right","t"]);
  assert.deepEqual(ids((await merge(first.db,r)).db),ids(first.db));
  assert.equal((await merge(first.db,first.db)).needsPush,false);
});

test("同一组页面在两台设备上顺序互相冲突时暂停", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections[0].pages = ["p","r","q"];
  r.notebooks[0].sections[0].pages = ["q","p","r"];
  await assert.rejects(merge(l,r),/排序/);
});

test("只改本机展开状态不会要求上传，云端目录修改正常生效", async () => {
  const [l,r] = await pair();
  l.notebooks[0].collapsed = true;
  r.notebooks[0].name = "云端重命名";
  const {db,needsPush} = await merge(l,r);
  assert.equal(db.notebooks[0].name,"云端重命名");
  assert.equal(db.notebooks[0].collapsed,true);
  assert.equal(needsPush,false);
});

test("同名不同编号分区分别保留，重复编号拒绝合并", async () => {
  const [l,r] = await pair();
  l.notebooks[0].sections.push({id:"u",name:"重复编号",pages:[]});
  await assert.rejects(merge(l,r),/编号/);
  l.notebooks[0].sections.at(-1).id = "more";
  l.notebooks[0].sections.at(-1).name = "资料";
  const {db} = await merge(l,r);
  assert.equal(db.notebooks[0].sections.filter(s=>s.name==="资料").length,2);
});
test("目录基线不包含页面标题、正文或本机密钥", async () => {
  const db = fixture();
  db.pages.p.title = "不可复制的标题";
  db.pages.p.blocks = [{type:"text",html:"不可复制的正文"}];
  db.prefs.sync.davKey = "不可复制的密码";
  const snapshot = await pageBase(db,"before");
  assert.ok(snapshot.tree);
  assert.equal(JSON.stringify(snapshot).includes("不可复制"),false);
});

test("旧版有未上传修改时遇到不同的云端目录，不静默覆盖本机改名", async () => {
  const [l,r] = await pair();
  delete l.prefs.sync.pageBase.tree;
  l.prefs.sync.pendingUpload = true;
  l.notebooks[0].name = "本机改名";
  r.pages.e.title = "手机更新";
  await assert.rejects(merge(l,r), /旧版缺少目录基线/);
});
test("云端独自移动整本目录或调整顺序，本机采纳后不会回推", async () => {
  const [l,r] = await pair();
  open(r);
  moveSectionTo("s","u","after");
  r.notebooks.reverse();
  r.pages.p.children.reverse();
  const {db,needsPush} = await merge(l,r);
  assert.equal(db.pages.e.notebookId,"b");
  assert.deepEqual(db.pages.p.children,["d","c"]);
  assert.equal(needsPush,false);
});

test("固定种子随机拖拽后，每页只有一个入口，另一台设备的正文不丢失", async () => {
  let seed = 66;
  const rand = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
  function verify(db) {
    const seen = new Set(), sections = new Set();
    function walk(list, book) {
      for (const section of list || []) {
        assert.ok(!sections.has(section.id));
        sections.add(section.id);
        function explore(ids, parent = null) {
          for (const id of ids || []) {
            assert.ok(!seen.has(id));
            seen.add(id);
            const p = db.pages[id];
            assert.equal(p.parentId, parent);
            assert.equal(p.sectionId, section.id);
            assert.equal(p.notebookId, book);
            explore(p.children, id);
          }
        }
        explore(section.pages);
        walk(section.children, book);
      }
    }
    for (const book of db.notebooks) walk(book.sections, book.id);
    assert.equal(seen.size, 36);
    assert.equal(sections.size, 9);
  }

  for (let round = 0; round < 100; round++) {
    const local = { pages:{}, notebooks:[], trashed:[], prefs:{} };
    for (let i = 0; i < 3; i++) {
      const book = {id:"b"+i, name:"笔记本", sections:[]};
      local.notebooks.push(book);
      for (let j = 0; j < 3; j++) {
        const section = {id:"s"+(3*i+j), name:"分区", children:[], pages:[]};
        book.sections.push(section);
        for (let k = 0; k < 4; k++) {
          const id = "p"+(12*i+4*j+k);
          section.pages.push(id);
          local.pages[id] = {id, sectionId:section.id, notebookId:book.id, title:id,
            parentId:null, children:[], blocks:[]};
        }
      }
    }
    const remote = structuredClone(local);
    local.prefs.sync = {baseHash:"old", pageBase:await pageBase(remote,"old")};
    open(local);
    for (let i = 0; i < 70; i++) {
      const section = rand(5) === 0;
      const key = () => section ? "s"+rand(9) : "p"+rand(36);
      const move = section ? moveSectionTo : movePageTo;
      move(key(), key(), ["child","before","after"][rand(3)]);
      verify(local);
    }
    const edited = "p"+rand(36);
    remote.pages[edited].title = "手机修改";
    const {db, conflicts} = await merge(local,remote);
    assert.deepEqual(conflicts, []);
    verify(db);
    assert.equal(db.pages[edited].title, "手机修改");
    assert.deepEqual((await pageBase(local,"a")).tree, (await pageBase(db,"b")).tree);
    assert.equal((await merge(db, db)).needsPush, false);
  }
});
