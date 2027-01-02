import test from "node:test";
import assert from "node:assert/strict";
import { mergeWorkspace, pageBase, rememberPurge } from "../ui/js/sync-merge.js";

const page = (html, id = "p") => ({ id, title: "工作", sectionId: "s", notebookId: "n",
  updated: 100, blocks: [{ id: "b", type: "text", html }], children: [], parentId: null });
const db = html => ({ notebooks: [{ id: "n", sections: [{ id: "s", pages: ["p"] }] }],
  pages: { p: page(html) }, trashed: [], prefs: { theme: "dark", sync: {} } });
const base = async (local, prior) => {
  local.prefs.sync = { baseHash: "before", pageBase: await pageBase(prior, "before") };
  return local;
};
const merge = (a, b) => mergeWorkspace(a, b, "latest");
function remove(d) {
  d.trashed.push({ page: { ...d.pages.p, deletedAt: 5 }, at: 5 });
  delete d.pages.p;
  d.notebooks[0].sections[0].pages = [];
  return d;
}
const texts = d => Object.values(d.pages).map(p => p.blocks[0].html).sort();

for (const side of ["local", "remote"]) {
  for (const text of ["短", "同字数", ""]) {
    test(side + " edit wins even when shorter, equal or blank: " + text, async () => {
      const local = await base(db("旧内容"), db("旧内容")), remote = db("旧内容");
      (side === "local" ? local : remote).pages.p.blocks[0].html = text;
      const { db: result, conflicts, needsPush } = await merge(local, remote);
      assert.deepEqual(texts(result), [text]);
      assert.deepEqual(conflicts, []);
      assert.equal(needsPush, side === "local");
    });
  }
}

test("same length concurrent edits create exactly one visible copy, including on retry", async () => {
  const local = await base(db("甲方"), db("旧稿")), cloud = db("乙方");
  cloud.prefs = { theme: "light" };
  const before = JSON.stringify([local, cloud]);
  const first = await merge(local, cloud);
  assert.equal(JSON.stringify([local, cloud]), before);
  assert.deepEqual(texts(first.db), ["乙方", "甲方"].sort());
  assert.equal(first.conflicts.length, 1);
  const key = first.conflicts[0];
  assert.match(first.db.pages[key].title, /同步冲突副本/);
  assert.ok(first.db.notebooks[0].sections[0].pages.includes(key));
  assert.equal(first.db.prefs.theme, "dark");
  const second = await merge(first.db, cloud);
  assert.deepEqual(second.conflicts, []);
  assert.deepEqual(texts(first.db), texts(second.db));
  assert.equal(second.db.prefs.sync.pageBase.pages[key], undefined);
});

test("unknown base preserves both pages, ignores device clock and key order", async () => {
  const a = db("a"), b = db("b");
  assert.equal((await merge(a, b)).conflicts.length, 1);
  b.pages.p = Object.fromEntries(Object.entries(a.pages.p).reverse());
  b.pages.p.updated = 999999;
  assert.equal((await merge(a, b)).conflicts.length, 0);
});

test("two complete block lists survive a same-page conflict", async () => {
  const a = db("one"), b = db("two");
  a.pages.p.blocks.push({id:"local",type:"text",html:"L"});
  b.pages.p.blocks.push({id:"cloud",type:"text",html:"R"});
  const res = await merge(a, b);
  assert.deepEqual(res.db.pages.p.blocks, b.pages.p.blocks);
  assert.deepEqual(res.db.pages[res.conflicts[0]].blocks, a.pages.p.blocks);
});

test("shorter upgraded table is retained without reverting display format", async () => {
  const initial = db("same");
  Object.assign(initial.pages.p.blocks[0], { type:"table", displayFmtVer:3 });
  const a = await base(structuredClone(initial), initial);
  a.pages.p.blocks[0].displayFmtVer = 4;
  assert.equal((await merge(a, initial)).db.pages.p.blocks[0].displayFmtVer, 4);
});

test("missing rows alone do not prove deletion; legacy arrays and folders stay reachable", async () => {
  const local = db("a"), remote = db("b");
  remote.pages = [page("b", "q")];
  remote.notebooks = [];
  const result = await merge(local, remote);
  assert.deepEqual(Object.keys(result.db.pages), ["p", "q"]);
  assert.deepEqual(result.db.notebooks[0].sections[0].pages, ["p", "q"]);
});

for (const source of ["local","remote"]) {
  test(source + " trash removes the stale active page even without a baseline", async () => {
    const a = db("same"), b = db("same");
    remove(source === "local" ? a : b);
    const result = await merge(a, b);
    assert.deepEqual(result.db.pages, {});
    assert.equal(result.db.trashed.length, 1);
    assert.deepEqual(result.db.notebooks[0].sections[0].pages, []);
  });
}
test("delete vs edit keeps deleted original and a visible copy of the edit", async () => {
  const a = await base(remove(db("base")), db("base"));
  const result = await merge(a, db("edited"));
  assert.equal(result.db.pages.p, undefined);
  assert.equal(result.db.trashed[0].page.blocks[0].html, "base");
  assert.deepEqual(texts(result.db), ["edited"]);
  assert.equal(result.conflicts.length, 1);
});
test("explicit restore from a shared trash state removes the stale tombstone", async () => {
  const deleted = remove(db("old"));
  const result = await merge(await base(db("old"), deleted), deleted);
  assert.deepEqual(texts(result.db), ["old"]);
  assert.deepEqual(result.db.trashed, []);
});
test("permanent removal keeps no text and prevents stale page resurrection", async () => {
  const a = remove(db("sensitive"));
  await rememberPurge(a, a.trashed[0]);
  a.trashed = [];
  const result = await merge(a, db("sensitive"));
  assert.ok(!JSON.stringify(result.db).includes("sensitive"));
  assert.deepEqual(result.db.pages, {});
  assert.deepEqual(result.db.trashed, []);
  assert.deepEqual(texts((await merge(a,db("new edit"))).db), ["new edit"]);
});
test("a trashed notebook cannot resurrect via an old remote section", async () => {
  const a = db("same"), b = db("same");
  a.trashed = [{kind:"notebook", notebook:a.notebooks.pop(), pages:a.pages}];
  a.pages = {};
  const result = await merge(a,b);
  assert.equal(result.db.notebooks.length,0);
  assert.equal(result.db.trashed[0].pages.p.id,"p");
  assert.deepEqual(result.db.pages,{});
});
test("independent edits on different pages converge without conflicts", async () => {
  const original = db("original");
  original.pages.q = page("original","q");
  const a = await base(structuredClone(original), original), b = structuredClone(original);
  a.pages.p = page("left"); b.pages.q = page("right","q");
  const result = await merge(a,b);
  assert.deepEqual(texts(result.db),["left","right"]);
  assert.equal(result.conflicts.length,0);
  assert.equal((await merge(result.db,result.db)).needsPush,false);
});
test("duplicate IDs or hierarchy cycles fail before overwrite", async () => {
  const b = db("page");
  b.pages = [page("a"), page("b")];
  await assert.rejects(merge(db("x"), b),/编号/);
  const c = db("z"); c.pages.p.parentId = "p";
  await assert.rejects(merge(db("z"), c),/循环/);
});

test("同一冲突再次发生时，旧副本已被编辑也不会吞掉新稿；重试复用新副本", async () => {
  const phone = await base(db("手机"), db("旧稿"));
  const first = await merge(phone, db("电脑"));
  const oldId = first.conflicts[0];
  const cloud = structuredClone(first.db);
  cloud.pages[oldId].blocks[0].html = "已整理副本";
  cloud.pages.p.blocks[0].html = "电脑续写";
  const next = await merge(phone, cloud);
  assert.deepEqual(texts(next.db), ["已整理副本", "电脑续写", "手机"].sort());
  assert.equal(next.conflicts.length, 1);
  assert.notEqual(next.conflicts[0], oldId);
  assert.equal(next.needsPush, true);
  const retry = await merge(phone, next.db);
  assert.deepEqual(retry.conflicts, []);
  assert.deepEqual(texts(retry.db), texts(next.db));
  assert.equal(retry.needsPush, false);
});
