import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import test from "node:test";

const source = readFileSync(new URL("../ui/js/store.js", import.meta.url), "utf8");
function harness(saveDb) {
  const S = { db: { value: "a" } }, events = [];
  const code = source.slice(source.indexOf("let editRevision"), source.indexOf("const versionAt"));
  const api = runInNewContext(code.replaceAll("export ", "") + "\n({ markDirty, saveNow })", {
    S, api: { saveDb }, emit: name => events.push(name),
    debounce: () => () => {}, now: Date.now, currentPage: () => null
  });
  return { ...api, S, events };
}

test("newer edits survive the previous write and simultaneous close", async () => {
  const writes = [], finish = [];
  const h = harness(json => new Promise(resolve => {
    writes.push(JSON.parse(json).value);
    finish.push(resolve);
  }));
  h.markDirty();
  const first = h.saveNow();
  await new Promise(setImmediate);
  h.S.db.value = "b";
  h.markDirty();
  const closing = h.saveNow();
  assert.equal(first, closing);
  assert.deepEqual(writes, ["a"]);
  finish.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(writes, ["a", "b"]);
  assert.equal(h.S.dirty, true);
  assert.ok(!h.events.includes("saved"));
  finish.shift()();
  await closing;
  assert.equal(h.S.dirty, false);
  assert.equal(h.S.saving, false);
  assert.equal(h.events.filter(x => x === "saved").length, 1);
});

test("failed write keeps changes pending until a successful retry", async () => {
  let fail = true;
  const h = harness(async () => { if (fail) throw Error("disk full"); });
  h.markDirty();
  await assert.rejects(h.saveNow(), /disk full/);
  assert.ok(h.S.dirty && !h.S.saving && h.events.includes("save-error"));
  fail = false;
  await h.saveNow();
  assert.equal(h.S.dirty, false);
});
