import test from "node:test";
import assert from "node:assert/strict";
let invoke;
globalThis.window = { __TAURI__: { core: { invoke: (...args) => invoke(...args) } } };
const { buildMirrorFiles, writeMirror } = await import("../ui/js/mirror.js");
const { S } = await import("../ui/js/store.js");
function fixture() {
  return {
    notebooks: [
      { name: "Book", sections: [
        { name: "A", pages: ["a"], children: [{ name: "Title.md", pages: ["c"] }] },
        { name: "a", pages: ["d"] },
      ] },
      { name: "book", sections: [{ name: "a", pages: ["e"] }] },
    ],
    pages: Object.fromEntries([..."abcde"].map(id => [id, {
      id, title: "Title", updated: 1, blocks: [],
      children: id === "a" ? ["b"] : id === "b" ? ["a"] : [],
    }])),
  };
}
test("全量镜像包括子页，截断循环引用，重名文件和目录不冲突", () => {
  const files = buildMirrorFiles(fixture());
  assert.equal(files.length, 11);
  assert.equal(new Set(files.map(f => f.path.toLowerCase())).size, files.length);
  assert.deepEqual(files.filter(f => f.path.endsWith(".md")).map(f => f.path), [
    "Book/A/Title.md", "Book/A/Title (2).md", "Book/A/Title.md (2)/Title.md",
    "Book/a (2)/Title.md", "book (2)/a/Title.md",
  ]);
});
test("增量镜像保留重名序号，写入期间等长改动不会漏掉，删除后重建", async () => {
  S.db = fixture();
  const child = S.db.pages.b;
  child.blocks = [{ type: "file", name: "doc", source: {asset: "aa"} }];
  const calls = [];
  invoke = (cmd, { files }) => {
    calls.push({cmd, files});
    if (calls.length === 1) child.blocks[0].source.asset = "bb";
    return files.length;
  };
  await writeMirror();
  await writeMirror();
  await writeMirror();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, "write_mirror");
  assert.equal(calls[1].cmd, "write_mirror_patch");
  assert.equal(calls[1].files.length, 2);
  assert.equal(calls[1].files[1].path, "Book/A/Title (2).ink.json");
  assert.equal(JSON.parse(calls[1].files[1].content).blocks[0].source.asset, "bb");
  child.deletedAt = 1;
  await writeMirror();
  assert.equal(calls[2].cmd, "write_mirror");
  assert.equal(calls[2].files.length, 9);
});
