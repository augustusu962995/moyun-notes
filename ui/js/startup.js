import { S, init } from "./store.js";
import * as api from "./api.js";

// 失败时留在启动屏，不进入首次自动保存、同步或窗口关闭写入流程。
export async function openWorkspace() {
  try {
    await init();
    return true;
  } catch (error) {
    S.db = null;
    const splash = document.getElementById("boot-splash");
    splash.removeAttribute("aria-hidden");
    splash.setAttribute("role", "alert");
    splash.replaceChildren();
    const add = (tag, text) => {
      const el = document.createElement(tag);
      el.textContent = text;
      splash.append(el);
      return el;
    };
    add("strong", "笔记未能打开，已暂停自动保存和同步");
    add("div", String(error?.message || error));
    const retry = add("button", "重新打开");
    retry.onclick = () => location.reload();
    if (!api.isTauri || !S.ws) return false;
    const folder = add("button", "打开工作区文件夹");
    folder.onclick = () => api.revealPath(S.ws.dir).catch(e => add("div", String(e)));
    try {
      const preview = await api.recoverDb();
      add("div", `可用副本：${preview.name}（${preview.pages} 页）`);
      add("div", "恢复后可能缺少最近的编辑。损坏的原文件会保留，请核对笔记后再开启同步。");
      const restore = add("button", "确认从此副本恢复");
      restore.onclick = async () => {
        restore.disabled = retry.disabled = true;
        try {
          await api.recoverDb(preview.token);
          location.reload();
        } catch (e) {
          add("div", String(e?.message || e));
          retry.disabled = false;
        }
      };
    } catch (e) {
      add("div", String(e?.message || e));
    }
    return false;
  }
}
