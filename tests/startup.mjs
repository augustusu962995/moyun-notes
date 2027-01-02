import assert from "node:assert/strict";
import test, { beforeEach, afterEach } from "node:test";

let raw, calls, elements, reloads, preview, restoreError;
globalThis.window = { __TAURI__: { core: {
  async invoke(command, args) {
    calls.push([command, args]);
    if (command === "ws_info") return { dir: "workspace" };
    if (command === "load_db") {
      if (raw instanceof Error) throw raw;
      return raw;
    }
    if (command === "recover_db") {
      if (args.token === null && preview) return preview;
      if (!preview || args.token !== preview.token) throw Error("无可用备份");
      if (restoreError) throw restoreError;
      return preview;
    }
    throw Error("unexpected command: " + command);
  }
} } };
globalThis.location = { reload: () => reloads++ };
globalThis.document = {
  documentElement: { dataset: {} },
  getElementById: () => ({
    replaceChildren() {}, setAttribute() {}, removeAttribute() {},
    append(el) { elements.push(el); },
  }),
  createElement: tag => ({ tag }),
};
const { openWorkspace } = await import("../ui/js/startup.js");
const { S, scheduleSave } = await import("../ui/js/store.js");
const button = text => elements.find(el => el.tag === "button" && el.textContent.includes(text));

afterEach(() => {
  S.dirty = false;
  scheduleSave.flush();
});

beforeEach(() => {
  S.db = S.ws = S.pageId = null;
  calls = [];
  elements = [];
  reloads = 0;
  preview = restoreError = null;
});

test("a new workspace can initialize the welcome notebook", async () => {
  raw = "null";
  assert.equal(await openWorkspace(), true);
  assert.ok(S.db.notebooks.length);
  assert.deepEqual(calls.map(c => c[0]), ["ws_info", "load_db"]);
});

test("an empty notebook list still preserves pages, trash and preferences", async () => {
  raw = JSON.stringify({ notebooks: [], pages: { p: { id: "p", blocks: [] } },
    trashed: [{ kind: "notebook", at: 123 }], prefs: { theme: "dark" } });
  assert.equal(await openWorkspace(), true);
  assert.equal(S.db.notebooks.length, 0);
  assert.equal(S.db.pages.p.id, "p");
  assert.equal(S.db.trashed[0].at, 123);
  assert.equal(S.db.prefs.theme, "dark");
});

for (const [label, data] of [
  ["truncated JSON", '{"notebooks":'],
  ["missing pages", '{"notebooks":[{}]}'],
  ["empty file", ""],
  ["read failure", Error("I/O")],
]) {
  test(label + " stops startup without saving or restoring", async () => {
    raw = data;
    assert.equal(await openWorkspace(), false);
    assert.equal(S.db, null);
    assert.deepEqual(calls.map(c => c[0]), ["ws_info", "load_db", "recover_db"]);
    assert.equal(calls.at(-1)[1].token, null);
    assert.equal(button("确认"), undefined);
    assert.equal(reloads, 0);
  });
}

test("only a confirmation sends the displayed backup token and reloads", async () => {
  raw = Error("lost file");
  preview = { name: "backups/inknote-1.json", pages: 2, token: "selected" };
  assert.equal(await openWorkspace(), false);
  assert.equal(calls.length, 3);
  assert.equal(reloads, 0);
  await button("确认").onclick();
  assert.deepEqual(calls.at(-1), ["recover_db", { token: "selected" }]);
  assert.equal(reloads, 1);
});

test("a changed backup or failed restore keeps the app paused", async () => {
  raw = Error("invalid file");
  preview = { name: "inknote.json.tmp", pages: 3, token: "old" };
  restoreError = Error("文件已变化");
  assert.equal(await openWorkspace(), false);
  await button("确认").onclick();
  assert.equal(reloads, 0);
  assert.equal(button("确认").disabled, true);
  assert.equal(button("重新打开").disabled, false);
  assert.equal(S.db, null);
  assert.ok(elements.some(el => el.textContent.includes("文件已变化")));
});
