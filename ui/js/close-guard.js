// 桌面退出时一并等待连接设置和正文。定时网络核对不阻塞退出。
import { S, saveNow, hasPendingSave } from "./store.js";

const pending = new Set();
// 等待一笔慢写入时，另一笔操作可能在下一轮采样前已失败并离开 pending。
let failures = 0;
export function holdForClose(operation) {
  pending.add(operation);
  const release = () => pending.delete(operation);
  operation.then(value => {
    if (value === false) failures++;
    release();
  }, () => { failures++; release(); });
  return operation;
}

export function hasPendingWrites() {
  return hasPendingSave() || pending.size > 0;
}

// 点击安装可能直接调起原生重启，不一定经过窗口关闭事件。
export async function flushLocalWrites(alsoWait = null) {
  const baseline = failures;
  while (hasPendingWrites() || alsoWait) {
    const batch = [...pending];
    if (alsoWait) {
      batch.push(alsoWait);
      alsoWait = null;
    }
    if (hasPendingSave()) {
      if (!S.db) return false;
      batch.push(saveNow());
    }
    const results = await Promise.allSettled(batch);
    if (failures !== baseline || results.some(r => r.status === "rejected" || r.value === false)) return false;
    // 写入期间仍可编辑或启动另一笔设置保存，必须再次检查。
  }
  return true;
}

// 统一接管退出，避免 close() 再次派发关闭请求，也让权限拒绝能够反馈到界面。
export function bindCloseGuard(win, notify = () => {}) {
  let closing = false;
  return win.onCloseRequested(async event => {
    event.preventDefault();
    if (closing) return;
    closing = true;
    let destroyed = false;
    const timer = setTimeout(() => notify("仍在等待保存或关闭窗口，请稍候"), 3000);
    try {
      while (hasPendingWrites()) {
        if (!await flushLocalWrites()) {
          notify("保存未完成，窗口已保留。请检查笔记和同步设置后重试");
          return;
        }
      }
      await win.destroy();
      destroyed = true;
    } catch (error) {
      console.warn("Window close failed", error);
      notify("窗口关闭失败，请检查应用版本和窗口权限后重试");
    } finally {
      clearTimeout(timer);
      if (!destroyed) closing = false;
    }
  });
}
