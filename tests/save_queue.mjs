import assert from "node:assert/strict";
import test, { afterEach, mock } from "node:test";

// Exercise the actual store, debounce and API wrapper. Only the native bridge is fake.
const invoke = mock.fn();
globalThis.window = { __TAURI__: { core: { invoke } } };
const { S, markDirty, saveNow, on, scheduleSave } = await import("../ui/js/store.js");
delete globalThis.window;

// Node 20 does not yet provide Promise.withResolvers().
function pendingWrite() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function harness(saveDb) {
  const events = [], versions = [];
  Object.assign(S, {
    db: { value: "a", pages: {} }, pageId: null, dirty: false,
    saving: false, lastSaved: 0, listeners: {},
  });
  for (const name of ["saving", "saved", "save-error"]) on(name, () => events.push(name));
  invoke.mock.mockImplementation((command, args) => {
    if (command === "save_db") return saveDb(args.json);
    if (command === "save_version") return versions.push(args);
    assert.fail("unexpected command: " + command);
  });
  return { events, versions };
}

afterEach(() => {
  // Cancel the pending debounce timer without triggering another write.
  S.dirty = false;
  scheduleSave.flush();
  invoke.mock.resetCalls();
});

test("newer edits survive the previous write and simultaneous close", async () => {
  const writes = [], finish = [];
  const h = harness(json => new Promise(resolve => {
    writes.push(JSON.parse(json).value);
    finish.push(resolve);
  }));
  markDirty();
  const first = saveNow();
  await new Promise(setImmediate);
  S.db.value = "b";
  markDirty();
  const closing = saveNow();
  assert.equal(first, closing);
  assert.deepEqual(writes, ["a"]);
  finish.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(writes, ["a", "b"]);
  assert.equal(S.dirty, true);
  assert.ok(!h.events.includes("saved"));
  finish.shift()();
  await closing;
  assert.equal(S.dirty, false);
  assert.equal(S.saving, false);
  assert.equal(h.events.filter(x => x === "saved").length, 1);
});

test("failed write keeps changes pending until a successful retry", async () => {
  let fail = true;
  const h = harness(async () => { if (fail) throw Error("disk full"); });
  markDirty();
  await assert.rejects(saveNow(), /disk full/);
  assert.ok(S.dirty && !S.saving && h.events.includes("save-error"));
  fail = false;
  await saveNow();
  assert.equal(S.dirty, false);
});

test("rapid edits coalesce and a late autosave does not repeat a manual save", async () => {
  const writes = [];
  const h = harness(json => writes.push(JSON.parse(json).value));
  for (const value of ["first", "second", "final"]) {
    S.db.value = value;
    markDirty();
  }
  assert.deepEqual(writes, []);
  await saveNow();
  scheduleSave.flush();
  await new Promise(setImmediate);
  assert.deepEqual(writes, ["final"]);
  assert.deepEqual(h.events, ["saving", "saved"]);
});

test("autosave writes only the last edit in a burst", async () => {
  const writes = [];
  const h = harness(json => writes.push(JSON.parse(json).value));
  markDirty();
  S.db.value = "b";
  markDirty();
  assert.deepEqual(writes, []);
  scheduleSave.flush();
  await new Promise(setImmediate);
  assert.deepEqual(writes, ["b"]);
  assert.deepEqual(h.events, ["saving", "saved"]);
  assert.ok(!S.dirty && !S.saving);
});

test("all waiters see an in-flight failure; retry writes the latest edit", async () => {
  const writes = [];
  const disk = pendingWrite();
  const h = harness(json => {
    writes.push(JSON.parse(json).value);
    if (writes.length === 1) return disk.promise;
  });
  markDirty();
  const first = saveNow();
  await new Promise(setImmediate);
  S.db.value = "edited during write";
  markDirty();
  const closing = saveNow();
  const rejected = Promise.all([first, closing].map(p => assert.rejects(p, /disk full/)));
  disk.reject(new Error("disk full"));
  await rejected;
  assert.deepEqual(h.events, ["saving", "save-error"]);
  assert.equal(S.lastSaved, 0);
  assert.ok(S.dirty && !S.saving);
  await saveNow();
  assert.deepEqual(writes, ["a", "edited during write"]);
  assert.equal(S.dirty, false);
});

test("finishing an old database write cannot acknowledge its replacement", async () => {
  const writes = [];
  const disk = pendingWrite();
  const h = harness(json => {
    writes.push(JSON.parse(json).value);
    return disk.promise;
  });
  markDirty();
  const first = saveNow();
  await new Promise(setImmediate);
  S.db = { value: "replacement", pages: {} };
  markDirty();
  disk.resolve();
  await first;
  assert.ok(S.dirty && !S.saving);
  assert.equal(S.lastSaved, 0);
  assert.ok(!h.events.includes("saved"));
  await saveNow();
  assert.deepEqual(writes, ["a", "replacement"]);
  assert.equal(S.dirty, false);
});

test("page history only records the final successful snapshot", async () => {
  const disk = pendingWrite();
  const writes = [];
  const h = harness(json => {
    writes.push(JSON.parse(json).pages.p);
    return disk.promise;
  });
  S.pageId = "p";
  S.db.pages.p = { id: "p", title: "draft", blocks: [] };
  markDirty();
  const saving = saveNow();
  await new Promise(setImmediate);
  S.db.pages.p.title = "定稿";
  markDirty();
  assert.deepEqual(h.versions, []);
  disk.resolve();
  await saving;
  assert.deepEqual(writes.map(p => p.title), ["draft", "定稿"]);
  assert.equal(h.versions.length, 1);
  assert.equal(h.versions[0].pageId, "p");
  assert.deepEqual(JSON.parse(h.versions[0].json), writes[1]);
});

test("serialization failure leaves the previous disk state untouched and allows retry", async () => {
  const writes = [];
  const h = harness(json => writes.push(JSON.parse(json).value));
  S.db.self = S.db;
  markDirty();
  await assert.rejects(saveNow(), TypeError);
  assert.deepEqual(writes, []);
  assert.ok(S.dirty && !S.saving);
  assert.deepEqual(h.events, ["saving", "save-error"]);
  delete S.db.self;
  await saveNow();
  assert.deepEqual(writes, ["a"]);
  assert.equal(S.dirty, false);
});
