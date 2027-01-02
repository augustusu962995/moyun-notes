// 桌面退出时一并等待连接设置和正文。定时网络核对不阻塞退出。
import { S, saveNow } from "./store.js";

const pending = new Set();
export function holdForClose(operation) {
  pending.add(operation);
  const release = () => pending.delete(operation);
  operation.then(release, release);
  return operation;
}

export function bindCloseGuard(win) {
  let closing = false;
  return win.onCloseRequested(async event => {
    if (!S.dirty && !S.saving && !pending.size) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    try {
      // 写设置期间仍可以输入。每轮重新核对，避免遗漏随后排队的写入。
      let failed = false;
      do {
        const batch = [...pending];
        if (S.dirty || S.saving) batch.push(saveNow());
        const results = await Promise.allSettled(batch);
        if (results.some(r => r.status === "rejected" || r.value === false)) failed = true;
        // 保存错误已由对应模块展示，等待用户处理，避免自动重试死循环。
        if (failed) return;
      } while (S.dirty || S.saving || pending.size);
      await win.close();
    } finally {
      closing = false;
    }
  });
}
