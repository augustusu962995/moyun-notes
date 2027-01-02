import test from "node:test";
import assert from "node:assert/strict";

let invoke;
const messages = [];
globalThis.window = { __TAURI__: { core: { invoke: (...args) => invoke(...args) } } };
globalThis.document = {
  querySelector: () => ({ appendChild: (el) => messages.push(el.className) }),
  createElement: () => ({ style: {}, remove() {} }),
};
const { saveEditedAsset, startWatch, stopWatch, isWatching } = await import("../ui/js/external.js");

for (const suffix of ["docx", "xlsx"]) {
  test("编辑共用附件仅替换当前块 " + suffix, async () => {
    const asset = "before." + suffix;
    const old = { source: { asset, path: "original" }, asset };
    const edited = { ...old };
    invoke = (cmd, args) => {
      assert.equal(cmd, "copy_into_asset");
      assert.deepEqual(args, { asset, from: "changed" });
      return "after." + suffix;
    };
    assert.equal(await saveEditedAsset(edited, "changed"), true);
    assert.equal(edited.source.asset, "after." + suffix);
    assert.equal(edited.asset, edited.source.asset);
    assert.equal(edited.source.path, "original");
    assert.deepEqual(old, { source: { asset, path: "original" }, asset });
  });
}

test("回写失败或无返回值保留原件，外链不生成附件", async () => {
  const b = { source: { asset: "a" } };
  invoke = () => { throw Error("disk full"); };
  await assert.rejects(saveEditedAsset(b, "source"), /disk full/);
  assert.equal(await saveEditedAsset({ source: { path: "x" } }, "x"), true);
  invoke = () => null;
  await assert.rejects(saveEditedAsset(b, "source"), /保存附件失败/);
  assert.equal(b.source.asset, "a");
});

function mockWatch(t) {
  let poll;
  messages.length = 0;
  t.mock.method(globalThis, "setInterval", fn => { poll = fn; return 1; });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(globalThis, "setTimeout", () => {});
  t.after(() => stopWatch("b"));
  return () => poll();
}

test("回读串行，失败只提示一次，重试成功才确认版本", async t => {
  const tick = mockWatch(t);
  let m = 1, calls = 0, resume;
  invoke = () => m;
  await startWatch("b", "external", async () => {
    calls++;
    if (calls === 1) await new Promise(resolve => { resume = resolve; });
    if (calls === 2) throw Error("locked");
    return calls >= 3;
  });
  m = 2;
  const pending = tick();
  await new Promise(resolve => setImmediate(resolve));
  await tick();
  assert.equal(calls, 1);
  resume();
  await pending;
  await tick();
  await tick();
  await tick();
  assert.equal(calls, 3);
  assert.deepEqual(messages, ["toast err", "toast ok"]);
  m = 3;
  await tick();
  assert.equal(calls, 4);
});

test("停止监视时忽略仍在进行的附件回写", async t => {
  const tick = mockWatch(t);
  let m = 1, resume;
  const b = { source: { asset: "old" } };
  invoke = cmd => cmd === "file_mtime" ? m : new Promise(resolve => { resume = resolve; });
  await startWatch("b", "external", (path, active) => saveEditedAsset(b, path, active));
  m++;
  const pending = tick();
  await new Promise(resolve => setImmediate(resolve));
  stopWatch("b");
  resume("new");
  await pending;
  assert.equal(isWatching("b"), false);
  assert.equal(b.source.asset, "old");
  assert.deepEqual(messages, []);
});
