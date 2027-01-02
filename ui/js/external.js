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

/** 只更新被编辑的块，保留其他块和历史快照引用的附件。 */
export async function saveEditedAsset(block, path, active = () => true) {
  const old = block.source?.asset;
  if (!active()) return false;
  if (!old) return true;
  const asset = await api.copyIntoAsset(old, path);
  if (!active()) return false;
  if (typeof asset !== "string" || !asset) throw new Error("保存附件失败");
  if (block.source?.asset !== old) throw new Error("附件已切换");
  // 某些复制操作会共用 source 对象，不能原地改写。
  block.source = { ...block.source, asset };
  if (block.asset === old) block.asset = asset;
  return true;
}

/** 每个块只允许一次回读，成功后才确认文件版本。 */
export function startWatch(blockId, path, onReload) {
  stopWatch(blockId);
  const state = { timer: null, path };
  watchers.set(blockId, state);
  const active = () => watchers.get(blockId) === state;
  let busy = false, last = null, warned = null;
  const poll = async () => {
    if (busy || !active()) return;
    busy = true;
    let m;
    try {
      m = await api.fileMtime(path);
      if (!active() || last === m) return;
      if (last !== null) {
        const ok = await onReload(path, active);
        if (!active()) return;
        if (!ok) throw new Error("内容暂不可读");
        toast("已从外部程序同步最新内容", "ok");
      }
      last = m;
      warned = null;
    } catch {
      if (active() && warned !== (m ?? "missing")) {
        warned = m ?? "missing";
        toast("暂时无法同步外部文件，将自动重试", "err");
      }
    } finally {
      busy = false;
    }
  };
  state.timer = setInterval(poll, 1500);
  return poll();
}

/**
 * 打开副本：嵌入副本走 external/<块ID>/<附件标识>/原文件名，关联模式直接用源文件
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
