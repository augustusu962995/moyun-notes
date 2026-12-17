/* 外部程序（Excel / WPS / Word）打开 + 文件变化自动回灌 */

import * as api from "./api.js";
import { toast } from "./util.js";

const watchers = new Map();

export function isWatching(blockId) {
  return watchers.has(blockId);
}

export function stopWatch(blockId) {
  const w = watchers.get(blockId);
  if (w) {
    clearInterval(w.timer);
    watchers.delete(blockId);
  }
}

/**
 * 监视外部文件，保存后自动回调
 * @param {string} blockId 块 id（同一个块只保留一个监视）
 * @param {string} path    被打开的文件路径
 * @param {(path:string)=>Promise<boolean>} onReload 返回 true 表示已更新
 */
export function startWatch(blockId, path, onReload) {
  stopWatch(blockId);
  let last = 0;
  api.fileMtime(path).then((t) => (last = t)).catch(() => {});
  const timer = setInterval(async () => {
    try {
      const m = await api.fileMtime(path);
      if (!last) {
        last = m;
        return;
      }
      if (m > last) {
        last = m;
        const ok = await onReload(path);
        if (ok) toast("已从外部程序同步最新内容", "ok");
      }
    } catch {
      /* 文件被移动/删除时忽略 */
    }
  }, 1500);
  watchers.set(blockId, { timer, path });
}

/**
 * 打开副本：嵌入副本走 external/<块ID>/原文件名，关联模式直接用源文件
 */
export async function resolveOpenPath(block, { preferSource = false } = {}) {
  const name = block.name || "table.xlsx";
  if (preferSource && block.source?.path) return block.source.path;
  if (block.source?.asset) return api.prepareExternal(block.id, block.source.asset, name);
  if (block.source?.path) {
    return api.prepareExternalFrom(block.id, block.source.path, name, (await api.wsInfo()).dir);
  }
  return "";
}
