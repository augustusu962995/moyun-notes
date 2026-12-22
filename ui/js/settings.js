/* 统一设置中心：外观（主题/毛玻璃）· 语言 · 系统（开机自启）· AI 与 MCP
 * 以中文原文为 key 走 i18n.tr()，切换语言后重开即生效。 */

import { S, markDirty, saveNow, applyTheme, applyGlass } from "./store.js";
import * as api from "./api.js";
import { $, esc, icon, toast, openModal, closeModal, confirmModal } from "./util.js";
import { tr, getLang, setLang } from "./i18n.js";
import { renderAll } from "./ui.js";
import * as B from "./blocks.js";
import { openAiMedia } from "./ai-media.js";
import { activeCustomTheme } from "./theme.js";
import {
  exportThemePackFile, importPackFromFile, showImportCodeModal, showThemeShareCode,
  setActiveCustomTheme, removeActiveCustomTheme,
} from "./packs.js";

let currentTab = "appearance";

const TABS = [
  ["appearance", "外观", "palette"],
  ["language", "语言", "text"],
  ["system", "系统", "grid"],
  ["ai", "AI 与 MCP", "cloud"],
];

/* MCP 服务脚本（纯 Python 标准库，stdio MCP，直接读写 inknote.json）。
   放这里是为了让用户能一键导出到自己的工作区，外部 AI（Claude/Cursor/Cherry 等）
   通过 MCP 即可读取、检索、新建笔记——实现「AI 自动记录笔记」。 */
const MCP_PY = `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""墨云笔记 MCP Server（stdio / JSON-RPC 2.0，纯标准库）
外部 AI 通过 MCP 读写本机 inknote.json，实现自动记录与检索笔记。
用法： python inknote_mcp.py <inknote.json 路径>
"""
import sys, json, os, time, uuid

DB = sys.argv[1] if len(sys.argv) > 1 else os.path.join(
    os.environ.get("APPDATA", os.path.expanduser("~")),
    "com.inknote.app", "inknote.json")

def load():
    with open(DB, "r", encoding="utf-8") as f: return json.load(f)

def save(db):
    db["updatedAt"] = int(time.time() * 1000)
    tmp = DB + ".mcp-tmp"
    with open(tmp, "w", encoding="utf-8") as f: json.dump(db, f, ensure_ascii=False, indent=1)
    os.replace(tmp, DB)

def plain(b):
    if b.get("type") in ("text", "combo"):
        s = b.get("html", "") or ""
        import re
        return re.sub(r"<[^>]+>", "", s).strip()
    if b.get("type") == "code": return (b.get("code", "") or "")[:400]
    return "[%s]" % b.get("type", "unknown")

def all_pages(db):
    out = []
    def walk(secs):
        for sec in secs or []:
            for pid in sec.get("pages", []) or []:
                p = db.get("pages", {}).get(pid)
                if not p: continue
                out.append((sec.get("name", ""), p))
                walk(sec.get("children"))
    for nb in db.get("notebooks", []): walk(nb.get("sections"))
    return out

TOOLS = [
    {"name": "list_notebooks", "description": "列出所有笔记本及分区", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "search_notes", "description": "按关键词搜索笔记标题和正文，返回匹配页面", "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]}},
    {"name": "read_note", "description": "按标题或 ID 读取一篇笔记的完整正文", "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]}},
    {"name": "create_note", "description": "新建一篇笔记并写入指定分区（默认第一个分区）", "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "content": {"type": "string"}, "section": {"type": "string"}}, "required": ["title", "content"]}},
    {"name": "append_note", "description": "向指定标题的笔记追加一段文字", "inputSchema": {"type": "object", "properties": {"title": {"type": "string"}, "content": {"type": "string"}}, "required": ["title", "content"]}},
]

def call(name, args):
    db = load()
    if name == "list_notebooks":
        return [{"name": nb.get("name"), "sections": [s.get("name") for s in nb.get("sections", [])]} for nb in db.get("notebooks", [])]
    if name == "search_notes":
        q = (args.get("query") or "").lower()
        res = []
        for secname, p in all_pages(db):
            text = " ".join(plain(b) for b in p.get("blocks", []) or [])
            if q in (p.get("title", "") or "").lower() or q in text.lower():
                res.append({"id": p.get("id"), "title": p.get("title"), "section": secname, "preview": text[:200]})
        return res[:30]
    if name == "read_note":
        key = (args.get("title") or "").lower()
        for secname, p in all_pages(db):
            if key in (p.get("id", "") or "").lower() or key == (p.get("title", "") or "").lower():
                body = "\\n\\n".join(plain(b) for b in p.get("blocks", []) or [] if plain(b))
                return {"title": p.get("title"), "section": secname, "content": body}
        return {"error": "没找到这篇笔记"}
    if name == "create_note":
        pid = "pg_" + uuid.uuid4().hex[:12]
        html = "<p>" + (args.get("content") or "").replace("\\n", "<br>") + "</p>"
        page = {"id": pid, "title": args.get("title") or "无标题", "blocks": [{"id": "b_" + uuid.uuid4().hex[:10], "type": "text", "html": html, "x": 0, "y": 0, "w": 620, "h": 120}], "createdAt": int(time.time()*1000), "updatedAt": int(time.time()*1000)}
        db.setdefault("pages", {})[pid] = page
        target = None
        secname = (args.get("section") or "").lower()
        for nb in db.get("notebooks", []):
            for sec in nb.get("sections", []):
                if not secname or (sec.get("name", "") or "").lower() == secname:
                    target = sec; break
            if target: break
        if not target and db.get("notebooks"):
            secs = db["notebooks"][0].get("sections", [])
            if secs: target = secs[0]
        if not target: return {"error": "没有可写入的分区"}
        target.setdefault("pages", []).append(pid)
        save(db)
        return {"ok": True, "id": pid, "title": page["title"], "section": target.get("name")}
    if name == "append_note":
        key = (args.get("title") or "").lower()
        for secname, p in all_pages(db):
            if key in (p.get("id", "") or "").lower() or key == (p.get("title", "") or "").lower():
                p.setdefault("blocks", []).append({"id": "b_" + uuid.uuid4().hex[:10], "type": "text", "html": "<p>" + (args.get("content") or "").replace("\\n", "<br>") + "</p>", "x": 0, "y": 0, "w": 620, "h": 120})
                p["updatedAt"] = int(time.time()*1000)
                save(db)
                return {"ok": True, "title": p.get("title")}
        return {"error": "没找到这篇笔记"}
    return {"error": "未知工具: " + name}

def handle(req):
    method = req.get("method")
    rid = req.get("id")
    if method == "initialize":
        return {"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}}, "serverInfo": {"name": "inknote", "version": "1.0"}}}
    if method in ("notifications/initialized", "initialized"): return None
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": rid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        p = req.get("params", {})
        try:
            result = call(p.get("name"), p.get("arguments") or {})
            return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}}
        except Exception as e:
            return {"jsonrpc": "2.0", "id": rid, "result": {"content": [{"type": "text", "text": json.dumps({"error": str(e)}, ensure_ascii=False)}], "isError": True}}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": rid, "result": {}}
    if rid is not None:
        return {"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}}
    return None

for line in sys.stdin:
    line = line.strip()
    if not line: continue
    try:
        resp = handle(json.loads(line))
        if resp:
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\\n")
            sys.stdout.flush()
    except Exception as e:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "error": {"code": -32700, "message": str(e)}}) + "\\n")
        sys.stdout.flush()
`;

function aiCfg() {
  return S.db.prefs.ai || (S.db.prefs.ai = { provider: "", baseUrl: "", apiKey: "", model: "", visionModel: "", audioModel: "", audioBaseUrl: "", audioApiKey: "" });
}

/* AI 服务商预设：只预填接口地址与常用模型；模型名还可以用「刷新模型列表」从服务商 /models 拉取后下拉选择。
   预设的模型名仅供参考（服务商可能调整/下线），以刷新出来的列表或官方文档为准。 */
const AI_PROVIDERS = [
  { id: "deepseek", name: "DeepSeek（国内可直连）", baseUrl: "https://api.deepseek.com/v1", chat: "deepseek-chat", vision: "", audio: "" },
  { id: "dashscope", name: "通义千问（阿里云百炼）", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", chat: "qwen-plus", vision: "qwen-vl-max", audio: "" },
  { id: "zhipu", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", chat: "glm-4-flash", vision: "glm-4v-flash", audio: "" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", chat: "gpt-4o-mini", vision: "gpt-4o", audio: "whisper-1" },
  { id: "siliconflow", name: "硅基流动 SiliconFlow", baseUrl: "https://api.siliconflow.cn/v1", chat: "Qwen/Qwen2.5-7B-Instruct", vision: "Qwen/Qwen2.5-VL-72B-Instruct", audio: "FunAudioLLM/SenseVoiceSmall" },
  { id: "groq", name: "Groq（语音识别快）", baseUrl: "https://api.groq.com/openai/v1", chat: "llama-3.3-70b-versatile", vision: "", audio: "whisper-large-v3-turbo" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", chat: "", vision: "", audio: "" },
  { id: "custom", name: "自定义（手动填写地址与模型）", baseUrl: "", chat: "", vision: "", audio: "" },
];
let aiModelsCache = { baseUrl: "", list: [] };
function aiProviderOf(c) {
  if (c.provider) {
    const hit = AI_PROVIDERS.find((p) => p.id === c.provider);
    if (hit) return hit;
  }
  const base = (c.baseUrl || "").trim().replace(/\/$/, "");
  const byUrl = base && AI_PROVIDERS.find((p) => p.id !== "custom" && p.baseUrl && p.baseUrl === base);
  return byUrl || AI_PROVIDERS[AI_PROVIDERS.length - 1];
}

function tabHtml(tab) {
  if (tab === "appearance") {
    const mode = S.db.prefs.theme || "light";
    const glass = S.db.prefs.glass !== false;
    const lib = Array.isArray(S.db.prefs.themeLibrary) ? S.db.prefs.themeLibrary : [];
    const curTheme = activeCustomTheme(S.db.prefs);
    const card = (v, label, sub) => `<button class="set-choice ${mode === v ? "is-on" : ""}" data-theme="${v}">
        <span class="set-choice-ico">${v === "light" ? "☀" : v === "dark" ? "☾" : "◐"}</span>
        <span class="set-choice-txt"><b>${tr(label)}</b><small>${tr(sub)}</small></span>
      </button>`;
    const themeChip = (id, name, c1, c2, c3, desc) => `<button class="theme-chip ${(curTheme?.id || "") === id ? "is-on" : ""}" data-ctheme="${esc(id)}" title="${esc(desc || "")}">
        <i class="theme-chip-dots" style="--c1:${esc(c1 || "#0f6cbd")};--c2:${esc(c2 || "#4cdade")};--c3:${esc(c3 || "#f3f3f3")}"></i>
        <span>${esc(name)}</span>
      </button>`;
    return `<h3 class="set-h">${tr("外观")}</h3>
      <p class="set-desc">${tr("选择你喜欢的阅读方式")}</p>
      <div class="set-choice-row">
        ${card("light", "浅色", "明亮清爽，白天阅读")}
        ${card("dark", "深色", "柔和护眼，夜间使用")}
        ${card("auto", "自动（跟随系统）", "随系统深浅自动切换")}
      </div>
      <div class="set-divider"></div>
      <h3 class="set-h">主题包 <span class="set-h-sub">自定义配色</span></h3>
      <p class="set-desc">导入 .inktheme.json / .inkpack.json 或分享码，给界面换一整套浅色 + 深色配色（只改变颜色，不会执行脚本）。</p>
      <div class="theme-lib">
        ${themeChip("", "内置默认", "#0f6cbd", "#4cdade", "#f3f3f3", "墨云笔记默认主题")}
        ${lib.map((t) => themeChip(t.id, t.name, t.light?.primary, t.dark?.primary, t.light?.surface, t.description)).join("")}
      </div>
      ${curTheme ? `<p class="set-note">当前主题包：<b>${esc(curTheme.name)}</b>${curTheme.author ? ` · ${esc(curTheme.author)}` : ""}${curTheme.description ? ` · ${esc(curTheme.description)}` : ""}</p>` : ""}
      <div class="set-actions">
        <button class="btn" data-theme-import>${icon("import")}导入主题/模板包…</button>
        <button class="btn" data-theme-code-in>${icon("link")}导入分享码…</button>
        <button class="btn" data-theme-export>${icon("download")}导出当前主题包</button>
        <button class="btn" data-theme-code>${icon("export")}主题分享码</button>
        ${curTheme ? `<button class="btn danger" data-theme-remove>移除当前主题</button>` : ""}
      </div>
      <div class="set-row">
        <div><b>${tr("毛玻璃效果")}</b><small>${tr("半透明模糊质感；关闭可更省电流畅")}</small></div>
        <button class="set-switch ${glass ? "is-on" : ""}" data-glass aria-label="${tr("毛玻璃效果")}"><span></span></button>
      </div>`;
  }
  if (tab === "language") {
    const lang = getLang();
    return `<h3 class="set-h">${tr("界面语言")}</h3>
      <p class="set-desc">${tr("切换后菜单与提示会立即更新")}</p>
      <div class="set-choice-row">
        <button class="set-choice ${lang === "zh" ? "is-on" : ""}" data-lang="zh">
          <span class="set-choice-ico">中</span><span class="set-choice-txt"><b>简体中文</b><small>Chinese (Simplified)</small></span>
        </button>
        <button class="set-choice ${lang === "en" ? "is-on" : ""}" data-lang="en">
          <span class="set-choice-ico">A</span><span class="set-choice-txt"><b>English</b><small>English</small></span>
        </button>
      </div>`;
  }
  if (tab === "system") {
    return `<h3 class="set-h">${tr("系统")}</h3>
      <div id="autostart-box" class="set-row">
        <div><b>${tr("随系统启动")}</b><small>${tr("开机自动运行墨云笔记")}</small></div>
        <button class="set-switch" data-autostart aria-label="${tr("随系统启动")}"><span></span></button>
      </div>
      <div class="set-actions">
        <button class="btn" data-open="launch">${tr("启动页与默认位置")}</button>
      </div>
      <p class="set-note">${tr("部分省电软件会拦截开机自启，请在系统设置中允许")}</p>`;
  }
  if (tab === "ai") {
    const c = aiCfg();
    const prov = aiProviderOf(c);
    const models = aiModelsCache.baseUrl && aiModelsCache.baseUrl === (c.baseUrl || "").trim() ? aiModelsCache.list : [];
    const opts = (cur, allowInherit) => {
      const list = models.slice();
      if (cur && !list.includes(cur)) list.unshift(cur);
      return `<option value="">${allowInherit ? "（留空沿用对话模型）" : "（请选择）"}</option>` +
        list.map((m) => `<option value="${esc(m)}" ${m === cur ? "selected" : ""}>${esc(m)}</option>`).join("");
    };
    const modelHint = [prov.chat && `对话 ${prov.chat}`, prov.vision && `识图 ${prov.vision}`, prov.audio && `语音 ${prov.audio}`].filter(Boolean).join(" · ");
    return `<h3 class="set-h">${tr("人工智能")}</h3>
      <p class="set-desc">${tr("三步：选服务商 → 填 API Key → 刷新模型列表选模型并测试。请求由本机直连服务商，Key 存系统凭据库，不上传云端。")}</p>
      <div class="ai-grid">
        <label class="set-field"><span>${tr("服务商")}</span>
          <select data-ai="provider">${AI_PROVIDERS.map((p) => `<option value="${p.id}" ${p.id === prov.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
        <label class="set-field"><span>${tr("AI 接口地址")}</span>
          <input data-ai="baseUrl" value="${esc(c.baseUrl || "")}" placeholder="https://api.deepseek.com/v1"></label>
      </div>
      <label class="set-field"><span>${tr("API Key")} <em class="key-badge" data-key-badge="apiKey">${c.apiKey ? tr("已保存到系统凭据库") : tr("未设置")}</em></span>
        <span class="key-row"><input data-ai="apiKey" data-secret type="password" value="" autocomplete="off" placeholder="${c.apiKey ? tr("已保存，留空不修改；输入则覆盖") : "sk-..."}">${c.apiKey ? `<button type="button" class="key-clear" data-ai-clear="apiKey">${tr("清除")}</button>` : ""}</span></label>
      <div class="ai-model-bar">
        <button type="button" class="btn" data-ai-models>${tr("刷新模型列表")}</button>
        <span class="ai-hint">${models.length ? `已获取 ${models.length} 个模型，可在下面下拉选择` : (modelHint ? `该服务商常用：${esc(modelHint)}` : "填好 Key 后点这里从服务商获取可用模型")}</span>
      </div>
      ${models.length ? `<div class="ai-picks">
        <label class="set-field"><span>${tr("对话模型")}</span><select data-ai-pick="model">${opts(c.model || "", false)}</select></label>
        <label class="set-field"><span>${tr("识图模型（截图分析）")}</span><select data-ai-pick="visionModel">${opts(c.visionModel || "", true)}</select></label>
        <label class="set-field"><span>${tr("语音识别模型")}</span><select data-ai-pick="audioModel">${opts(c.audioModel || "", true)}</select></label>
      </div>` : ""}
      <details class="set-adv" ${models.length ? "" : "open"}>
        <summary>${tr("手动填写模型名与高级选项")}</summary>
        <label class="set-field"><span>${tr("对话模型")}</span>
          <input data-ai="model" value="${esc(c.model || "")}" placeholder="${esc(prov.chat || "gpt-4o-mini / deepseek-chat")}"></label>
        <label class="set-field"><span>${tr("识图模型（截图分析）")}</span>
          <input data-ai="visionModel" value="${esc(c.visionModel || "")}" placeholder="${esc(prov.vision || "gpt-4o / qwen-vl-max / glm-4v（留空沿用对话模型）")}"></label>
        <label class="set-field"><span>${tr("语音识别模型")}</span>
          <input data-ai="audioModel" value="${esc(c.audioModel || "")}" placeholder="${esc(prov.audio || "whisper-1（留空默认 whisper-1）")}"></label>
        <div class="ai-grid">
          <label class="set-field"><span>${tr("语音接口地址（可选，独立服务商时填）")}</span>
            <input data-ai="audioBaseUrl" value="${esc(c.audioBaseUrl || "")}" placeholder="https://api.groq.com/openai/v1（留空沿用上面接口地址）"></label>
          <label class="set-field"><span>${tr("语音接口 Key（可选）")} <em class="key-badge" data-key-badge="audioApiKey">${c.audioApiKey ? tr("已保存到系统凭据库") : tr("未设置")}</em></span>
            <span class="key-row"><input data-ai="audioApiKey" data-secret type="password" value="" autocomplete="off" placeholder="${c.audioApiKey ? tr("已保存，留空不修改；输入则覆盖") : tr("sk-...（留空沿用上面的 Key）")}">${c.audioApiKey ? `<button type="button" class="key-clear" data-ai-clear="audioApiKey">${tr("清除")}</button>` : ""}</span></label>
        </div>
      </details>
      <div class="set-actions">
        <button class="btn" data-ai-save>${tr("保存")}</button>
        <button class="btn primary" data-ai-test>${tr("测试连接")}</button>
        <button class="btn" data-ai-quick>${tr("打开 AI 速记")}</button>
        <button class="btn" data-ai-voice>${tr("语音 / 录音转文字")}</button>
        <button class="btn" data-ai-vision>${tr("截图 / 聊天截图分析")}</button>
      </div>
      <div class="ai-test-out" data-ai-out hidden></div>
      <p class="set-note">${tr("「测试连接」会分别试对话 / 识图（1×1 测试图）/ 语音（0.25 秒静音）并逐项给出结果与原因；识图需多模态模型，语音需接口支持 /audio/transcriptions（如 OpenAI whisper-1、Groq whisper、硅基流动 SenseVoice）。预设模型名仅供参考，以刷新出的列表为准。")}</p>
      <div class="set-divider"></div>
      <h3 class="set-h">MCP ${tr("服务器")}</h3>
      <p class="set-desc">${tr("导出轻量 MCP 服务脚本，让 Claude / Cursor 等 AI 直接读写你的笔记（自动记录、检索）")}</p>
      <div class="set-actions">
        <button class="btn" data-mcp-export>${tr("导出 MCP 脚本")}</button>
        <button class="btn" data-mcp-config>${tr("查看接入配置")}</button>
      </div>
      <pre class="set-code" hidden data-mcp-code>${esc(mcpConfigText())}</pre>`;
  }
  return "";
}

function mcpConfigText() {
  return `# 1) 先点「导出 MCP 脚本」，保存到如 D:\\inknote-mcp.py
# 2) 在 AI 客户端的 MCP 配置里加入（把路径换成你保存的位置）：
{
  "mcpServers": {
    "inknote": {
      "command": "python",
      "args": ["D:\\\\inknote-mcp.py", "C:\\\\Users\\\\你的用户名\\\\AppData\\\\Roaming\\\\com.inknote.app\\\\inknote.json"]
    }
  }
}`;
}

function renderTabs(body) {
  body.innerHTML = `
    <div class="set-tabs">
      ${TABS.map(([id, label, ico]) => `<button class="set-tab ${currentTab === id ? "is-on" : ""}" data-tab="${id}">${tr(label)}</button>`).join("")}
    </div>
    <div class="set-panel">${tabHtml(currentTab)}</div>`;
  bindPanel(body);
}

function bindPanel(body) {
  body.querySelectorAll("[data-tab]").forEach((b) => {
    b.onclick = () => { currentTab = b.dataset.tab; renderTabs(body); };
  });
  body.querySelectorAll("[data-theme]").forEach((b) => {
    b.onclick = () => {
      applyTheme(b.dataset.theme);
      markDirty();
      syncThemeBtn();
      renderTabs(body);
    };
  });
  // 主题包：选择 / 导入文件 / 粘贴分享码 / 导出 / 移除
  body.querySelectorAll("[data-ctheme]").forEach((b) => {
    b.onclick = () => {
      setActiveCustomTheme(b.dataset.ctheme || "");
      syncThemeBtn();
      renderTabs(body);
      const cur = activeCustomTheme(S.db.prefs);
      toast(cur ? `已应用主题包「${cur.name}」` : "已切换回内置主题", "ok");
    };
  });
  body.querySelector("[data-theme-import]")?.addEventListener("click", async () => {
    const sum = await importPackFromFile();
    if (sum) { syncThemeBtn(); renderTabs(body); }
  });
  body.querySelector("[data-theme-code-in]")?.addEventListener("click", () => {
    showImportCodeModal(() => openSettings());
  });
  body.querySelector("[data-theme-export]")?.addEventListener("click", () => { exportThemePackFile(); });
  body.querySelector("[data-theme-code]")?.addEventListener("click", () => showThemeShareCode());
  body.querySelector("[data-theme-remove]")?.addEventListener("click", () => {
    removeActiveCustomTheme();
    syncThemeBtn();
    renderTabs(body);
    toast("已移除当前主题包，恢复内置配色", "ok");
  });
  const gs = body.querySelector("[data-glass]");
  if (gs) gs.onclick = () => {
    const on = document.documentElement.dataset.glass !== "on";
    applyGlass(on); markDirty();
    gs.classList.toggle("is-on", on);
  };
  body.querySelectorAll("[data-lang]").forEach((b) => {
    b.onclick = () => {
      setLang(b.dataset.lang);
      renderTabs(body);
      toast(tr("界面语言已更新"), "ok");
    };
  });
  const as = body.querySelector("[data-autostart]");
  if (as) initAutostart(as);
  body.querySelector('[data-open="launch"]')?.addEventListener("click", () => {
    closeModal();
    document.querySelector('[data-rail="launch"], [data-menu="file"]')?.click();
  });

  body.querySelectorAll("[data-ai]").forEach((el) => {
    const k = el.dataset.ai;
    el.oninput = () => {
      // 密钥框留空 = 不修改已保存的密钥（真实值由 Rust 从系统凭据库回填到 aiCfg 中，不在 DOM 明文展示）
      if (el.dataset.secret && el.value === "") return;
      if (k === "provider") return;
      aiCfg()[k] = el.value;
    };
    el.onchange = () => {
      if (el.dataset.secret && el.value === "") return;
      if (k === "provider") {
        // 切换服务商：接口地址与常用模型若是空/仍是旧服务商预设值，则一并换成新预设（不覆盖用户手填的内容）
        const c = aiCfg();
        const oldProv = aiProviderOf(c);
        const np = AI_PROVIDERS.find((p) => p.id === el.value) || AI_PROVIDERS[AI_PROVIDERS.length - 1];
        c.provider = np.id;
        if (np.baseUrl && (!c.baseUrl || c.baseUrl === oldProv.baseUrl)) c.baseUrl = np.baseUrl;
        if (!c.model || c.model === oldProv.chat) c.model = np.chat || "";
        if (!c.visionModel || c.visionModel === oldProv.vision) c.visionModel = np.vision || "";
        if (!c.audioModel || c.audioModel === oldProv.audio) c.audioModel = np.audio || "";
        aiModelsCache = { baseUrl: "", list: [] };
        markDirty();
        renderTabs(body);
        return;
      }
      aiCfg()[k] = el.value;
      if (k === "baseUrl") aiModelsCache = { baseUrl: "", list: [] };
      markDirty();
    };
  });
  body.querySelector("[data-ai-models]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const c = aiCfg();
    if (!c.baseUrl) { toast(tr("请先选择服务商或填写接口地址"), "err"); return; }
    if (!c.apiKey) { toast(tr("请先填写 API Key"), "err"); return; }
    btn.disabled = true; const oldTxt = btn.textContent; btn.textContent = tr("获取中…");
    try {
      const list = await api.aiListModels({ baseUrl: c.baseUrl || "", apiKey: c.apiKey || "", model: c.model || "" });
      aiModelsCache = { baseUrl: (c.baseUrl || "").trim(), list };
      renderTabs(body);
      toast(`已获取 ${list.length} 个模型`, "ok");
    } catch (err) {
      toast(tr("获取模型失败") + "：" + (err?.message || err), "err");
      btn.disabled = false; btn.textContent = oldTxt;
    }
  });
  body.querySelectorAll("[data-ai-pick]").forEach((sel) => {
    sel.onchange = () => {
      if (!sel.value) return;
      aiCfg()[sel.dataset.aiPick] = sel.value;
      markDirty();
    };
  });
  body.querySelectorAll("[data-ai-clear]").forEach((btn) => {
    btn.onclick = async () => {
      const k = btn.dataset.aiClear;
      aiCfg()[k] = "";
      markDirty();
      await saveNow();
      renderTabs(body);
      toast(tr("已清除") + " " + k, "ok");
    };
  });
  body.querySelector("[data-ai-save]")?.addEventListener("click", async () => {
    await saveNow(); toast(tr("配置已保存"), "ok");
  });
  body.querySelector("[data-ai-test]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    const c = aiCfg();
    const out = body.querySelector("[data-ai-out]");
    if (!c.baseUrl) { toast(tr("请先选择服务商或填写 AI 接口地址"), "err"); return; }
    if (!c.apiKey) { toast(tr("请先填写 API Key"), "err"); return; }
    const cfgForRust = {
      baseUrl: c.baseUrl || "", apiKey: c.apiKey || "", model: c.model || "",
      visionModel: c.visionModel || "", audioModel: c.audioModel || "",
      audioBaseUrl: c.audioBaseUrl || "", audioApiKey: c.audioApiKey || "",
    };
    const prov = aiProviderOf(c);
    const kinds = [["chat", "对话", c.model || prov.chat || "默认模型"]];
    if (c.visionModel || c.model || prov.vision) kinds.push(["vision", "识图", c.visionModel || c.model || prov.vision || ""]);
    if (c.audioModel || c.audioBaseUrl || prov.audio) kinds.push(["audio", "语音", c.audioModel || prov.audio || "whisper-1"]);
    btn.disabled = true; const oldTxt = btn.textContent; btn.textContent = tr("测试中…");
    if (out) {
      out.hidden = false;
      out.innerHTML = kinds.map(([k, name]) =>
        `<div class="ai-test-row" data-test-row="${k}"><span class="ai-test-dot">…</span><b>${name}</b><span data-test-msg="${k}">正在测试…</span></div>`
      ).join("");
    }
    for (const [k] of kinds) {
      const row = out?.querySelector(`[data-test-row="${k}"]`);
      try {
        const msg = await api.aiProbe(cfgForRust, k);
        if (row) {
          row.classList.add("ok");
          row.querySelector(".ai-test-dot").textContent = "✓";
          row.querySelector(`[data-test-msg="${k}"]`).textContent = msg;
        }
      } catch (err) {
        const m = String(err?.message || err);
        if (row) {
          row.classList.add("bad");
          row.querySelector(".ai-test-dot").textContent = "✗";
          row.querySelector(`[data-test-msg="${k}"]`).textContent = m;
        }
      }
    }
    btn.disabled = false; btn.textContent = oldTxt;
  });
  body.querySelector("[data-ai-quick]")?.addEventListener("click", () => { closeModal(); openQuickNote(); });
  body.querySelector("[data-ai-voice]")?.addEventListener("click", () => { closeModal(); openAiMedia("voice"); });
  body.querySelector("[data-ai-vision]")?.addEventListener("click", () => { closeModal(); openAiMedia("vision"); });
  body.querySelector("[data-mcp-export]")?.addEventListener("click", async () => {
    try {
      const p = await api.pickSave({ defaultPath: "inknote-mcp.py", filters: [{ name: "Python", extensions: ["py"] }] });
      if (p) { await api.writeTextFile(p, MCP_PY); toast(tr("MCP 脚本已导出") + ": " + p, "ok"); }
    } catch (err) { toast(`${tr("导出失败")}: ${err.message || err}`, "err"); }
  });
  body.querySelector("[data-mcp-config]")?.addEventListener("click", () => {
    const pre = body.querySelector("[data-mcp-code]");
    if (pre) pre.hidden = !pre.hidden;
  });
}

async function initAutostart(btn) {
  try {
    const st = await api.getAutostart();
    if (!st.supported) {
      btn.disabled = true;
      btn.closest(".set-row")?.querySelector("small")?.replaceChildren(document.createTextNode(tr("当前平台（安卓）不支持开机自启")));
      return;
    }
    btn.classList.toggle("is-on", !!st.enabled);
    btn.onclick = async () => {
      const next = btn.classList.contains("is-on") ? false : true;
      try {
        const r = await api.setAutostart(next);
        btn.classList.toggle("is-on", !!r.enabled);
        toast(tr("开机自启已") + (r.enabled ? tr("开启") : tr("关闭")), "ok");
      } catch (err) { toast(`${tr("设置失败")}: ${err.message || err}`, "err"); }
    };
  } catch { btn.disabled = true; }
}

function syncThemeBtn() {
  const b = document.querySelector("#btn-theme");
  const mode = S.db.prefs.theme || "light";
  if (b) b.innerHTML = icon(mode === "dark" ? "sun" : "moon");
}

export function openSettings() {
  openModal({
    title: tr("设置"),
    wide: true,
    body: `<div id="settings-root"></div>`,
    onMount: (body) => renderTabs(body.querySelector("#settings-root")),
  });
}

/* AI 速记：把一段文字交给 AI 整理成结构化笔记，插入当前页 */
export function openQuickNote() {
  const c = aiCfg();
  if (!c.baseUrl) { toast(tr("请先到 设置 → 人工智能 配置接口"), "err"); return; }
  openModal({
    title: tr("AI 速记"),
    body: `<p class="set-desc">${tr("把随手记的碎片交给 AI 整理成一条清晰笔记")}</p>
      <textarea id="qn-input" rows="7" style="width:100%;box-sizing:border-box;padding:12px;border-radius:12px;border:1px solid var(--md-outline-variant);background:transparent;color:inherit;font-size:14px" placeholder="${tr("在这里输入或粘贴要记录的内容…")}"></textarea>
      <div id="qn-result" class="qn-result" hidden></div>`,
    foot: `<button class="btn" data-k="cancel">${tr("取消")}</button><button class="btn primary" data-k="go">${tr("整理并插入")}</button>`,
    onMount: (body, foot) => {
      const input = body.querySelector("#qn-input");
      input.focus();
      foot.querySelector('[data-k="cancel"]').onclick = () => closeModal();
      foot.querySelector('[data-k="go"]').onclick = async () => {
        const text = input.value.trim();
        if (!text) { toast(tr("请先输入要记录的内容"), "err"); return; }
        const go = foot.querySelector('[data-k="go"]');
        go.disabled = true; go.textContent = tr("整理中…");
        try {
          const out = await api.aiChat(
            { baseUrl: c.baseUrl, apiKey: c.apiKey || "", model: c.model || "" },
            "你是笔记整理助手。把用户随手记的碎片整理成条理清晰的中文笔记：保留全部关键信息，用简短的小标题和要点组织，不要编造内容。直接输出整理后的正文，不要寒暄。",
            text, 900
          );
          B.addBlock("text", {}, { html: `<p>${esc(out).replace(/\n/g, "<br>")}</p>`, focus: false });
          toast(tr("已插入当前页"), "ok");
          closeModal();
        } catch (err) { toast(`${tr("整理失败")}: ${err.message || err}`, "err"); }
        go.disabled = false; go.textContent = tr("整理并插入");
      };
    },
  });
}
