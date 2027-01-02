#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Headless Chrome UI smoke test for InkNote (stdlib + websocket-client).

Checks:
  1. format bar visible (width > 0) with <= 10 primary buttons (8 + "more")
  2. all 31 formatting commands reachable across primary bar + "更多格式" popup
  3. selected text -> superscript button (inside popup) works
  4. caret in block (no selection) -> center-align applies to whole block
  5. "显示的笔记本" modal rows use flex layout and checkbox aligns with name
  6. narrow 900x560 window: sidebar hidden, toggle button opens overlay drawer
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UI = ROOT / "ui"


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(UI), **kw)

    def log_message(self, *a):
        pass


def find_chrome():
    cands = [
        os.environ.get("CHROME_BIN", ""),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        shutil.which("google-chrome") or "",
        shutil.which("chromium") or "",
        shutil.which("chromium-browser") or "",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]
    for c in cands:
        if c and Path(c).exists():
            return c
    raise RuntimeError("Chrome not found; set CHROME_BIN")


class CDP:
    def __init__(self, ws_url):
        import websocket

        self.ws = websocket.create_connection(ws_url, timeout=30, suppress_origin=True)
        self.n = 0

    def call(self, method, params=None):
        self.n += 1
        self.ws.send(json.dumps({"id": self.n, "method": method, "params": params or {}}))
        while True:
            msg = json.loads(self.ws.recv())
            if msg.get("id") == self.n:
                if "error" in msg:
                    raise RuntimeError(str(msg["error"]))
                return msg.get("result", {})

    def ev(self, expr, await_promise=False):
        r = self.call(
            "Runtime.evaluate",
            {"expression": expr, "returnByValue": True, "awaitPromise": await_promise},
        )
        res = r.get("result", {})
        if "exceptionDetails" in r:
            raise RuntimeError(json.dumps(r["exceptionDetails"], ensure_ascii=False)[:500])
        return res.get("value")


def main():
    import websocket  # noqa: F401  (fail early with clear message)
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()

    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    dbg = s.getsockname()[1]
    s.close()
    profile = tempfile.mkdtemp(prefix="inknote-ui-smoke-")
    chrome = find_chrome()
    proc = subprocess.Popen(
        [
            chrome,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--window-size=1400,900",
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            f"--remote-debugging-port={dbg}",
            f"--user-data-dir={profile}",
            f"http://127.0.0.1:{port}/index.html",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        tabs = None
        for _ in range(80):
            try:
                tabs = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{dbg}/json", timeout=2).read())
                tabs = [t for t in tabs if t.get("type") == "page"]
                if tabs:
                    break
            except Exception:
                pass
            time.sleep(0.25)
        if not tabs:
            raise RuntimeError("Chrome DevTools endpoint not ready")
        c = CDP(tabs[0]["webSocketDebuggerUrl"])
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        # wait app boot
        for _ in range(60):
            if c.ev("document.querySelectorAll('.b-text[contenteditable]').length"):
                break
            time.sleep(0.25)
        else:
            raise RuntimeError("app did not boot (no .b-text editor)")

        checks = []
        welcome = c.ev("""(async function(){
          const {S} = await import('./js/store.js');
          document.querySelector('[data-fr="demo"]').click();
          return {pages: Object.keys(S.db.pages).length, title: S.db.pages[S.pageId].title,
                  highlighted: !!document.querySelector('.block.is-welcome-hi .b-text[contenteditable]')};
        })()""", True)
        checks.append(("first launch: 查看示例 highlights the only editable welcome page",
            welcome["pages"] == 1 and welcome["title"].startswith("【示例】") and welcome["highlighted"], welcome))
        EXPECTED_CMDS = [
            "__cut", "__copy", "__brush", "bold", "italic", "underline", "strikeThrough", "hilite", "ink",
            "__caseLower", "removeFormat", "superscript", "subscript", "__border", "insertUnorderedList",
            "insertOrderedList", "__multilevel", "outdent", "indent", "__sort", "__paraMarks", "__shading",
            "justifyLeft", "justifyCenter", "justifyRight", "justifyFull", "__distribute", "datetime", "symbol",
            "__sizeUp", "__sizeDown",
        ]
        # 1. format bar layout: primary buttons must stay compact (<=10)
        st = json.loads(c.ev("""JSON.stringify((function(){
            var row=document.querySelector('#fmt-row');
            return {w:row?row.clientWidth:0, btns:row?row.querySelectorAll('.fmt-btn').length:0,
                    sels:row?row.querySelectorAll('.fmt-sel').length:0,
                    hasMore:!!(row&&row.querySelector('.fmt-btn[data-c="__more"]'))};
        })())"""))
        checks.append(("format bar visible + compact primary (<=10 buttons)", st["w"] > 200 and st["btns"] <= 10 and st["hasMore"] and st["sels"] >= 2, st))

        # 2. selection -> superscript
        ok_sup = c.ev("""(function(){
            var ed=document.querySelector('.b-text[contenteditable]');
            ed.focus();
            var tn=ed.firstChild;
            var r=document.createRange(); r.setStart(tn,0); r.setEnd(tn,Math.min(6,tn.length));
            var s=getSelection(); s.removeAllRanges(); s.addRange(r);
            document.dispatchEvent(new Event('selectionchange'));
            return 1;
        })()""")
        time.sleep(0.35)
        # 2. open "更多格式" popup: all 31 commands must be present & reachable
        c.ev("document.querySelector('#fmt-row .fmt-btn[data-c=\"__more\"]').click()")
        time.sleep(0.15)
        cmds = json.loads(c.ev("""JSON.stringify((function(){
            var prim=Array.from(document.querySelectorAll('#fmt-row > .fmt-btn')).map(function(b){return b.dataset.c}).filter(function(x){return x!=='__more'});
            var pop=Array.from(document.querySelectorAll('.fmt-more-pop .fmt-btn')).map(function(b){return b.dataset.c});
            var popSels=document.querySelectorAll('.fmt-more-pop .fmt-sel').length;
            return {prim:prim, pop:pop, popSels:popSels, popVisible:!!document.querySelector('.fmt-more-pop')};
        })())"""))
        all_cmds = set(cmds["prim"]) | set(cmds["pop"])
        missing = [x for x in EXPECTED_CMDS if x not in all_cmds]
        checks.append(("all 31 commands reachable in bar + more popup", cmds["popVisible"] and len(missing) == 0 and cmds["popSels"] >= 2, {"missing": missing, "primary": len(cmds["prim"]), "popup": len(cmds["pop"])}))
        # 3. selected text -> superscript (inside more popup)
        c.ev("document.querySelector('.fmt-more-pop .fmt-btn[data-c=\"superscript\"]').click()")
        time.sleep(0.2)
        html1 = c.ev("document.querySelector('.b-text[contenteditable]').innerHTML")
        checks.append(("selected text -> superscript", "<sup>" in html1, html1[:80]))

        # 3. caret only -> center align whole block
        c.ev("""(function(){
            var ed=document.querySelector('.b-text[contenteditable]');
            ed.innerHTML='Hello World'; ed.focus();
            var tn=ed.firstChild;
            var r=document.createRange(); r.setStart(tn,2); r.collapse(true);
            var s=getSelection(); s.removeAllRanges(); s.addRange(r);
            document.dispatchEvent(new Event('selectionchange'));
            return 1;
        })()""")
        time.sleep(0.35)
        c.ev("(function(){ if(!document.querySelector('.fmt-more-pop')) document.querySelector('#fmt-row .fmt-btn[data-c=\"__more\"]').click(); return 1; })()")
        time.sleep(0.15)
        c.ev("document.querySelector('.fmt-more-pop .fmt-btn[data-c=\"justifyCenter\"]').click()")
        time.sleep(0.2)
        html2 = c.ev("document.querySelector('.b-text[contenteditable]').innerHTML")
        checks.append(("caret only -> align current paragraph", "text-align: center" in html2, html2[:90]))
        # 面板现在不会因命令自动收起：用完按 Esc 关闭，避免影响后续用例
        c.ev("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))")

        # 4. visibility modal row alignment
        c.ev("import('./js/ui.js').then(m=>{m.openNotebookVisibility();return 1})", True)
        time.sleep(0.3)
        align = json.loads(c.ev("""JSON.stringify((function(){
            var row=document.querySelector('.vis-row');
            if(!row) return {found:false};
            var disp=getComputedStyle(row).display;
            var cb=row.querySelector('input').getBoundingClientRect();
            var nm=row.querySelector('.vis-name').getBoundingClientRect();
            var cy=cb.top+cb.height/2, ny=nm.top+nm.height/2;
            return {found:true, display:disp, delta:Math.abs(cy-ny)};
        })())"""))
        checks.append(
            ("visible-notebooks modal row aligns", align.get("found") and align.get("display") == "flex" and align.get("delta", 99) < 10, align)
        )

        # 6. narrow window (900x560): sidebar collapses into a toggleable overlay drawer
        c.call("Emulation.setDeviceMetricsOverride", {"width": 900, "height": 560, "deviceScaleFactor": 1, "mobile": False})
        time.sleep(0.3)
        narrow_closed = json.loads(c.ev("""JSON.stringify((function(){
            var side=document.querySelector('#sidebar'), btn=document.querySelector('#btn-side');
            var cs=side?getComputedStyle(side).display:'';
            var bs=btn?getComputedStyle(btn).display:'';
            var ed=document.querySelector('#editor').getBoundingClientRect();
            return {side:cs, btn:bs, editorW:Math.round(ed.width)};
        })())"""))
        c.ev("document.querySelector('#btn-side').click()")
        time.sleep(0.25)
        narrow_open = json.loads(c.ev("""JSON.stringify((function(){
            var side=document.querySelector('#sidebar'), pg=document.querySelector('#pagelist'), bd=document.querySelector('#side-backdrop');
            return {side:side?getComputedStyle(side).display:'', sideRight:Math.round(side.getBoundingClientRect().right),
                    pg:pg?getComputedStyle(pg).display:'', bd:bd?getComputedStyle(bd).display:''};
        })())"""))
        c.ev("document.querySelector('#side-backdrop').click()")
        time.sleep(0.15)
        narrow_after = c.ev("document.body.classList.contains('side-open')")
        checks.append((
            "narrow 900px: drawer toggle works",
            narrow_closed["side"] == "none" and narrow_closed["btn"] != "none" and narrow_closed["editorW"] >= 880
            and narrow_open["side"] == "flex" and narrow_open["pg"] == "flex" and narrow_open["bd"] == "block"
            and narrow_open["sideRight"] > 150 and narrow_after is False,
            {"closed": narrow_closed, "open": narrow_open, "after": narrow_after},
        ))
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})

        # 7. settings -> AI tab: provider presets fill baseUrl/model; key field hidden; model/test buttons exist
        c.ev("import('./js/util.js').then(m=>{m.closeModal();return 1})", True)
        time.sleep(0.2)
        ai_ui = json.loads(c.ev("""import('./js/settings.js').then(async m=>{
          m.openSettings(); await new Promise(r=>setTimeout(r,250));
          const tab=document.querySelector('[data-tab="ai"]'); if(tab) tab.click();
          await new Promise(r=>setTimeout(r,200));
          const sel=document.querySelector('[data-ai="provider"]');
          const nOpt=sel? sel.options.length : 0;
          if(sel){ sel.value='deepseek'; sel.dispatchEvent(new Event('change',{bubbles:true})); }
          await new Promise(r=>setTimeout(r,250));
          const base=document.querySelector('[data-ai="baseUrl"]');
          const model=document.querySelector('[data-ai="model"]');
          const key=document.querySelector('[data-ai="apiKey"]');
          return JSON.stringify({providerSel:!!sel, options:nOpt, base: base?base.value:'', model: model?model.value:'',
            hasModelsBtn:!!document.querySelector('[data-ai-models]'), hasTestBtn:!!document.querySelector('[data-ai-test]'),
            hasKeyRow:!!key, keyEmpty: key? key.value==='' : false, hasAdv:!!document.querySelector('.set-adv')});
        })""", True))
        checks.append(("AI settings: provider presets + hidden key + model/test buttons",
            ai_ui["providerSel"] and ai_ui["options"] >= 6 and "deepseek" in ai_ui["base"] and ai_ui["model"] == "deepseek-chat"
            and ai_ui["hasModelsBtn"] and ai_ui["hasTestBtn"] and ai_ui["hasKeyRow"] and ai_ui["keyEmpty"] and ai_ui["hasAdv"], ai_ui))

        # 8. pairing code: encrypt/decrypt roundtrip, wrong code & tampering rejected, blob has no plaintext secret
        pair = json.loads(c.ev("""import('./js/pairing.js').then(async p=>{
          const payload={v:1,provider:'cos',bucket:'b-123',region:'ap-guangzhou',id:'AKIDtest',key:'SECRET-KEY',davUrl:'',davUser:'',davKey:''};
          const {code,blob}=await p.createPairing(payload);
          const back=await p.openPairing(code,blob);
          let wrong=false; try{ await p.openPairing('AAAAA-BBBBB', blob); }catch(e){ wrong=true; }
          let tamper=false; try{ const parts=blob.split('.'); parts[3]=parts[3].slice(0,-2)+(parts[3].endsWith('AA')?'BB':'AA'); await p.openPairing(code, parts.join('.')); }catch(e){ tamper=true; }
          return JSON.stringify({codeLen:code.length, blobPrefix:blob.slice(0,8), ok: back.key==='SECRET-KEY' && back.bucket==='b-123' && back.provider==='cos' && back.v===1, wrongCodeRejected:wrong, tamperRejected:tamper, blobHasPlain:blob.includes('SECRET')});
        })""", True))
        checks.append(("pairing code: encrypted roundtrip + rejects wrong code/tamper",
            pair["ok"] and pair["wrongCodeRejected"] and pair["tamperRejected"] and not pair["blobHasPlain"] and pair["blobPrefix"] == "INKPAIR1", pair))

        # 9. sync modal: wizard steps + doctor + pairing UI present, WebDAV tab first
        sw = json.loads(c.ev("""import('./js/util.js').then(async u=>{ u.closeModal(); const sy=await import('./js/sync.js'); sy.openSyncModal(); await new Promise(r=>setTimeout(r,350));
          return JSON.stringify({steps:document.querySelectorAll('.sync-steps li').length, doctor:!!document.querySelector('[data-k="doctor"]'), pairGen:!!document.querySelector('[data-k="pair-gen"]'), pairImp:!!document.querySelector('[data-k="pair-import"]'), firstTab:((document.querySelector('.spp-tab')||{}).dataset||{}).provider, e2ee:!!document.querySelector('.sync-e2ee'), e2eeChk:!!document.querySelector('#e2ee-on'), e2eePass:!!document.querySelector('#sync-e2ee-pass'), e2eeUnchecked:(document.querySelector('#e2ee-on')||{}).checked===false});
        })""", True))
        checks.append(("sync wizard: steps + doctor + pairing UI + e2ee block", sw["steps"] >= 3 and sw["doctor"] and sw["pairGen"] and sw["pairImp"] and sw["firstTab"] == "webdav" and sw["e2ee"] and sw["e2eeChk"] and sw["e2eePass"] and sw["e2eeUnchecked"], sw))
        c.ev("import('./js/util.js').then(u=>{u.closeModal();return 1})", True)

        # 10. menus: no duplicate items across 顶部菜单栏 and toolbar "⋯" menu; key actions have one home
        menus = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          const menu = document.querySelector('#menu');
          const closeMenu = () => { if (menu) menu.hidden = true; };
          const read = () => Array.from(document.querySelectorAll('#menu .ctx-item span')).map(s => s.textContent.trim());
          async function open(fn){ closeMenu(); fn(); await new Promise(r=>setTimeout(r,60)); const it=read(); closeMenu(); return it; }
          const out = {};
          for (const k of ['file','home','insert','draw','history','view','help']) {
            out[k] = await open(()=>document.querySelector('[data-menu="'+k+'"]').click());
          }
          out.more = await open(()=>document.querySelector('#toolbar [data-act="more"]').click());
          const dups = [];
          const es = Object.entries(out);
          for (let i=0;i<es.length;i++) for (let j=i+1;j<es.length;j++)
            for (const a of es[i][1]) for (const b of es[j][1]) if (a===b) dups.push(es[i][0]+' ∩ '+es[j][0]+': '+a);
          // 关键动作唯一的归属（检查更新放在左上角「菜单」，不进工具栏「更多」）
          const allItems = await open(()=>document.querySelector('[data-menu="all"]').click());
          const inFile = (x)=>out.file.includes(x);
          const inMore = (x)=>out.more.includes(x);
          return JSON.stringify({dups, file: out.file, more: out.more, view: out.view, help: out.help,
            ownership: { printInFile: inFile('打印…'), printInMore: inMore('打印…'), syncInFile: inFile('云同步设置'), syncInMore: inMore('云同步设置'),
                         importInFile: inFile('导入…'), importInMore: inMore('导入…'), exportInFile: inFile('导出…'), exportInMore: inMore('导出…'),
                         updateInAll: allItems.includes('检查更新'), updateInMore: inMore('检查更新') }});
        })()""", True))
        o = menus["ownership"]
        checks.append(("menus: no duplicated items (file vs ⋯ vs others) + single owner for key actions",
            len(menus["dups"]) == 0 and o["printInFile"] and not o["printInMore"] and o["syncInFile"] and not o["syncInMore"]
            and o["importInFile"] and not o["importInMore"] and o["exportInFile"] and not o["exportInMore"] and o["updateInAll"] and not o["updateInMore"],
            {"dups": menus["dups"], "file": len(menus["file"]), "more": menus["more"], "ownership": o}))

        # 11. web clip: article extraction drops nav/script/ads, keeps text/list/table/code/images, blocks conversion works
        clip = json.loads(c.ev("""import('./js/clipper.js').then(async cl=>{
          const html = `<!doctype html><html><head><title>测试文章 - 某站点</title><meta property="og:site_name" content="墨云测试站"></head><body>
            <header><nav><a href="/">首页</a></nav></header>
            <article>
              <h1>测试文章</h1>
              <p>这是第一段<strong>加粗</strong>和<a href="/rel/link">相对链接</a>，还有<a href="javascript:alert(1)">坏链接</a>。</p>
              <script>window.__xss=1</script>
              <ul><li>条目一</li><li>条目二</li></ul>
              <table><tr><th>姓名</th><th>分数</th></tr><tr><td>张三</td><td>95</td></tr></table>
              <pre><code class="language-js">const a = 1;</code></pre>
              <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAAIBRAA7" data-src="/img/pic.png" alt="示意图">
              <figure><img src="https://cdn.example.com/b.jpg" alt="第二图"><figcaption>图注</figcaption></figure>
            </article>
            <aside class="sidebar">侧栏推荐</aside>
            <footer>页脚版权</footer></body></html>`;
          const art = cl.extractArticle(html, 'https://example.com/post/1');
          const kinds = art.blocks.map(b=>b.kind);
          const firstP = art.blocks.find(b=>b.kind==='paragraph');
          const res = await cl.articleToBlocks(art, { fetchImage: async (u)=>({asset:'a_'+u.length+'.png', data_url:'data:image/png;base64,AA'}) });
          const blob = JSON.stringify(art.blocks);
          return JSON.stringify({title:art.title, site:art.site, kinds,
            firstHtml:firstP?firstP.html:'',
            imgSrcs: art.blocks.filter(b=>b.kind==='image').map(b=>b.src),
            table: (art.blocks.find(b=>b.kind==='table')||{}).rows,
            linkSafe: !(firstP?firstP.html:'').includes('javascript:'),
            xssOut: !blob.includes('__xss') && !blob.includes('侧栏推荐') && !blob.includes('页脚版权'),
            nb: res.blocks.length, imgs: res.images,
            types: res.blocks.map(b=>b.type),
            hasAsset: res.blocks.filter(b=>b.type==='image').every(b=>!!b.asset),
            ordered: res.blocks.map(b=>b.y).every((y,i,a)=>i===0||y>=a[i-1])});
        })""", True))
        ck = clip["kinds"]
        checks.append(("web clip: extract article + build note blocks",
            clip["title"] == "测试文章" and clip["site"] == "墨云测试站"
            and ck.count("list_item") == 2 and "table" in ck and "code" in ck and ck.count("image") == 2 and "paragraph" in ck
            and "<b>加粗</b>" in clip["firstHtml"] and "https://example.com/rel/link" in clip["firstHtml"]
            and clip["linkSafe"] and clip["xssOut"]
            and clip["imgSrcs"] == ["https://example.com/img/pic.png", "https://cdn.example.com/b.jpg"]
            and clip["table"] == [["姓名", "分数"], ["张三", "95"]]
            and clip["nb"] >= 6 and clip["imgs"] == 2 and clip["hasAsset"] and clip["ordered"],
            clip))

        # 12. system OCR: standalone modal exists (offline) + button inside AI vision modal
        ocr = json.loads(c.ev("""import('./js/ai-media.js').then(async ai=>{
          const u = await import('./js/util.js');
          u.closeModal(); ai.openSystemOcr(); await new Promise(r=>setTimeout(r,180));
          const mb = document.querySelector('#modal-body');
          const o = {drop:!!mb.querySelector('#ocr-drop'), goDisabled:(mb.querySelector('#ocr-go')||{}).disabled===true,
            result:!!mb.querySelector('#ocr-result'), note:(mb.innerText||'').includes('离线'), title:document.querySelector('#modal-title').textContent};
          u.closeModal(); ai.openAiMedia('vision');
          await new Promise(r=>setTimeout(r,280));
          o.aiSysBtn = !!document.querySelector('#aiv-sysocr');
          u.closeModal();
          return JSON.stringify(o);
        })""", True))
        checks.append(("system OCR: offline modal + button in AI vision tab",
            ocr.get("drop") and ocr.get("goDisabled") and ocr.get("result") and ocr.get("note") and ocr.get("aiSysBtn")
            and "系统 OCR" in ocr.get("title", ""), ocr))

        # 13. .one import: converter builds notebook/section/pages + blocks; import dialog lists web clip & OneNote .one
        one = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          const on = await import('./js/onenote.js');
          const doc = {title:'测试分区', pages:[{title:'第一页', blocks:[
            {kind:'heading', text:'小标题', html:'小标题'},
            {kind:'paragraph', text:'正文', html:'这是<b>正文</b>'},
            {kind:'list_item', text:'一', html:'一', ordered:true, level:0},
            {kind:'list_item', text:'二', html:'二', ordered:true, level:0},
            {kind:'table', rows:[['A','B'],['1','2']]},
            {kind:'image', asset:'pic.png', alt:'示意图'},
            {kind:'note', text:'[OneNote 附件] a.pdf'}
          ]}]};
          const m = on.oneDocToImport(doc, '我的笔记.one');
          const p0 = m.pages[0].blocks;
          const o = {nb:m.notebookName, sec:m.sectionName, pages:m.pages.length, title:m.pages[0].title,
            kinds:p0.map(b=>b.type), tableRows:(p0.find(b=>b.type==='table')||{}).sheets?.[0]?.rows||[],
            imgAsset:(p0.find(b=>b.type==='image')||{}).asset||'',
            orderedNum:p0.some(b=>b.type==='text' && b.html.includes('1. ')),
            bold:p0.some(b=>b.type==='text' && b.html.includes('<b>正文</b>')),
            note:p0.some(b=>b.type==='text' && b.html.includes('OneNote 附件'))};
          // open 文件 -> 导入…
          document.querySelector('[data-menu="file"]').click(); await new Promise(r=>setTimeout(r,80));
          const item=[...document.querySelectorAll('#menu .ctx-item span')].find(s=>s.textContent.trim()==='导入…');
          item.closest('.ctx-item').click(); await new Promise(r=>setTimeout(r,180));
          const body=document.querySelector('#modal-body');
          o.cards=[...body.querySelectorAll('.tpl-card')].map(card=>card.querySelector('.tpl-name').textContent.trim());
          u.closeModal();
          return JSON.stringify(o);
        })()""", True))
        checks.append((".one import: converter + import dialog entries",
            one["nb"] == "我的笔记" and one["sec"] == "测试分区" and one["pages"] == 1 and one["title"] == "第一页"
            and one["kinds"].count("text") == 5 and one["kinds"].count("table") == 1 and one["kinds"].count("image") == 1
            and one["tableRows"] == [["A", "B"], ["1", "2"]] and one["imgAsset"] == "pic.png"
            and one["orderedNum"] and one["bold"] and one["note"]
            and "网页剪藏" in one["cards"] and any("OneNote" in x and ".one" in x for x in one["cards"]),
            one))

        # 14. format "more" panel: labeled chips, stays open for chained formats, closes on outside click
        fmt = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const ed = document.querySelector('.b-text[contenteditable]'); ed.focus();
          ed.innerHTML = '格式面板测试文字'; ed.dispatchEvent(new Event('input', {bubbles:true}));
          const r = document.createRange(); r.selectNodeContents(ed);
          const s = getSelection(); s.removeAllRanges(); s.addRange(r);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,220));
          const more = document.querySelector('#fmt-row .fmt-btn[data-c="__more"]');
          if (!more) return JSON.stringify({noMore:true});
          more.click(); await new Promise(r=>setTimeout(r,150));
          const pop = document.querySelector('.fmt-more-pop');
          if (!pop) return JSON.stringify({noPop:true});
          const rect = pop.getBoundingClientRect();
          const o = {w: Math.round(rect.width), groups:[...pop.querySelectorAll('.fmt-mg-title')].map(x=>x.textContent.trim()),
            chips: pop.querySelectorAll('.fmt-chip').length,
            labels: [...pop.querySelectorAll('.fmt-chip .fc-lb')].map(x=>x.textContent.trim()),
            sizeSel: pop.querySelectorAll('select[data-f="size"]').length,
            inView: rect.left >= 0 && rect.right <= innerWidth + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1,
            before: ed.innerHTML};
          const st = pop.querySelector('.fmt-chip[data-c="strikeThrough"]'); st.click();
          await new Promise(r=>setTimeout(r,180));
          o.after = ed.innerHTML; o.stillOpen = !!document.querySelector('.fmt-more-pop');
          const cbtn = document.querySelector('.fmt-more-pop .fmt-chip[data-c="justifyCenter"]'); if (cbtn) cbtn.click();
          await new Promise(r=>setTimeout(r,180));
          o.after2 = ed.innerHTML; o.stillOpen2 = !!document.querySelector('.fmt-more-pop');
          document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true}));
          await new Promise(r=>setTimeout(r,100));
          o.closed = !document.querySelector('.fmt-more-pop');
          if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("format more panel: labels + wide layout + stays open + outside click closes",
            fmt.get("w", 0) >= 480 and fmt.get("groups") == ["文字", "段落", "插入"] and fmt.get("chips") == 28
            and all(x in fmt.get("labels", []) for x in ["删除线", "上标", "居中", "分散对齐", "日期时间", "文字色", "高亮"])
            and fmt.get("sizeSel") == 1 and fmt.get("inView") and fmt.get("stillOpen") and fmt.get("stillOpen2")
            and fmt.get("closed") and ("<s>" in fmt.get("after", "") or "line-through" in fmt.get("after", "")), fmt))

        editing = json.loads(c.ev(r"""(async () => {
          const host = document.createElement('div');
          host.innerHTML = '<div class="b-text" contenteditable="true"><ul><li>Alpha</li><li><br></li><li>Beta</li></ul></div><div class="b-text">Test<b>Find.86</b></div><table><tr><td>testfind.86</td></tr></table>';
          document.querySelector('#blocks').append(host);
          const ed = host.firstChild, sel = getSelection(), o = {};
          const key = (key,ctrlKey=false,shiftKey=false) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key,ctrlKey,shiftKey,bubbles:true,cancelable:true}));
          ed.focus();
          sel.collapse(ed.querySelectorAll('li')[1],0);
          key('Backspace');
          o.empty = ed.querySelectorAll('li').length === 2;
          const beta = ed.querySelector('li:last-child');
          sel.collapse(beta.firstChild,0);
          key('e',true);
          o.align = beta.style.textAlign === 'center' && !ed.querySelector('li').style.textAlign;
          key('Tab');
          o.indent = ed.querySelector('ul > li > ul > li') === beta && sel.anchorNode === beta.firstChild;
          key('Backspace');
          o.outdent = beta.parentElement === ed.firstChild && !ed.querySelector('li ul');
          key('Backspace');
          o.keep = ed.lastChild.nodeName === 'DIV' && ed.lastChild.textContent === 'Beta';
          ed.innerHTML = '<ol><li>One</li><li>Two</li><li>Three</li></ol>';
          const rows = ed.querySelectorAll('li');
          sel.setBaseAndExtent(rows[0].firstChild,0,rows[1].firstChild,3);
          key('Delete');
          o.multi = ed.innerHTML === '<ol><li>Three</li></ol>';
          ed.innerHTML = '<ol><li>A</li><li>B</li><li>C</li><li>D</li></ol>';
          const [a,b,c,d] = ed.querySelectorAll("li");
          sel.setBaseAndExtent(b.firstChild,0,c.firstChild,1);
          key("Tab");
          o.children = ed.firstChild.children.length === 2 && b.parentElement.parentElement === a && c.parentElement === b.parentElement;
          sel.collapse(b.firstChild,0);
          key("Tab",false,true);
          o.promote = ed.textContent === 'ABCD' && c.parentElement.parentElement === b && b.nextElementSibling === d;
          sel.collapse(c.firstChild,0);
          key("Backspace");
          o.promoteAgain = ed.firstChild.children.length === 4 && !ed.querySelector("li ol") && sel.anchorNode === c.firstChild;
          ed.innerHTML = '<ul><li> 前缀</li><li>甲<br>乙</li></ul>';
          const spaced = ed.querySelector("li");
          sel.collapse(spaced.firstChild,1);
          key("Backspace");
          o.space = spaced.isConnected && spaced.textContent === " 前缀";
          const soft = ed.querySelector("li:last-child");
          sel.collapse(soft.lastChild,0);
          key("Backspace");
          o.softBreak = soft.isConnected && soft.querySelector("br") !== null;
          sel.setBaseAndExtent(spaced.firstChild,1,soft.lastChild,1);
          key("Delete");
          o.partial = spaced.isConnected && soft.isConnected;
          ed.innerHTML = '<ul><li><br></li></ul>';
          sel.collapse(ed.querySelector('li'),0);
          key('Enter');
          o.exit = !ed.querySelector('li');
          const html = host.innerHTML;
          key('f',true);
          const input = document.querySelector('#page-find input');
          if (input) {
            input.value = 'testfind.86';
            input.dispatchEvent(new Event('input'));
            const count = () => input.nextElementSibling.textContent;
            o.matches = count() === '1/2' && CSS.highlights.get('find-all').size === 2;
            key('Enter'); o.next = count() === '2/2';
            const added = document.createTextNode(' testfind.86');
            host.children[1].append(added);
            await new Promise(resolve => setTimeout(resolve, 230));
            o.keepCurrent = count() === '3/3' && [...CSS.highlights.get('find-current')][0].startContainer.parentElement.tagName === 'TD';
            added.remove();
            await new Promise(resolve => setTimeout(resolve, 230));
            key('Enter',false,true); o.prev = count() === '1/2';
            key('Escape');
            o.restore = !document.querySelector('#page-find') && document.activeElement === ed && host.innerHTML === html;
          } else o.matches = false;
          key('f',true);
          const other = host.children[1];
          other.contentEditable = "true";
          other.focus();
          sel.collapse(other.firstChild,2);
          key("Escape");
          o.findEsc = !document.querySelector('#page-find') && document.activeElement === other && sel.anchorOffset === 2;
          host.remove();
          const real = document.querySelector('.b-text[contenteditable]');
          real.focus();
          const text = document.createTreeWalker(real,NodeFilter.SHOW_TEXT).nextNode();
          sel.collapse(text,1);
          key('f',true);
          key('Escape');
          o.caret = document.activeElement === real && sel.anchorNode === text && sel.anchorOffset === 1;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("List deletion, alignment, indentation and page find", all(editing.values()), editing))

        lists = json.loads(c.ev("""(async () => {
          const rf = await import('./js/richfmt.js');
          const {listTarget, changeList, styles} = await import('./js/lists.js');
          const left = document.createElement("div"), right = document.createElement("div");
          for (const el of [left,right]) {
            el.className="b-text"; el.contentEditable="true"; document.body.append(el);
          }
          const sel = getSelection(), o = {};
          const click = q => document.querySelector("#fmt-row "+q).click();
          right.textContent="untouched";
          right.focus(); sel.selectAllChildren(right); rf.capture();
          left.innerHTML="<div>first</div><div>second</div><div>third</div>";
          left.focus(); sel.collapse(left.children[1].firstChild, 2);
          document.dispatchEvent(new Event("selectionchange"));
          for (let i=0; i<40 && document.querySelector('#fmt-row [data-c="insertUnorderedList"]').disabled; i++)
            await new Promise(r=>setTimeout(r,25));
          click('[data-c="insertUnorderedList"]');
          o.left = left.querySelector('li')?.textContent === 'second' && !right.querySelector('li') && right.textContent==='untouched';
          o.caret = sel.anchorOffset===2 && sel.anchorNode.textContent==='second';
          click('[data-c="insertUnorderedList"]');
          o.toggle = !left.querySelector('ul') && left.children.length===3;
          sel.selectAllChildren(left);
          click('[data-list="ol"]');
          document.querySelector('.list-gallery [title="大写字母"]')?.click();
          o.number = left.querySelectorAll('ol>li').length===3 && left.firstChild.style.listStyleType==="upper-alpha";
          sel.selectAllChildren(left);
          click('[data-c="insertUnorderedList"]');
          o.convert = left.querySelectorAll('ul>li').length===3 && !left.querySelector('ol');
          left.innerHTML="a<br>b<br>c"; sel.selectAllChildren(left);
          changeList(listTarget(),"ul","square",()=>{});
          o.lines = left.querySelectorAll("li").length===3 && left.textContent==="abc";
          o.styles = Object.values(styles).flat().every(([v])=>CSS.supports("list-style-type",v));
          left.innerHTML="<div>abc</div><div>def</div>";
          sel.setBaseAndExtent(left.firstChild.firstChild,1,left.lastChild.firstChild,0);
          changeList(listTarget(),"ol",null,()=>{});
          o.boundary = left.querySelectorAll("li").length===1 && left.lastChild.textContent==="def";
          left.innerHTML='<ol start="4"><li>甲</li><li value="9" style="margin-inline-start:2em">乙</li><li>丙</li></ol>';
          const middle = left.querySelectorAll("li")[1];
          sel.setBaseAndExtent(middle.firstChild,0,middle.firstChild,1);
          changeList(listTarget(),"ol","upper-roman",()=>{});
          o.partialStyle = left.children.length === 1 && middle.style.listStyleType === "upper-roman"
            && middle.value === 9 && middle.style.marginInlineStart === "2em" && String(sel) === "乙";
          changeList(listTarget(),"ul","square",()=>{});
          o.continueNumber = left.children.length === 3 && left.firstChild.start === 4 && left.lastChild.start === 10
            && left.textContent === "甲乙丙" && left.children[1].firstChild.style.marginInlineStart === "2em";
          left.innerHTML="<ol reversed><li>甲</li><li>乙</li><li>丙</li></ol>";
          sel.collapse(left.querySelectorAll("li")[1].firstChild,0);
          changeList(listTarget(),"ol","none",()=>{});
          o.reverse = left.firstChild.start === 3 && left.lastChild.start === 1 && left.children[1].tagName === "DIV";
          left.innerHTML='<ol start="4"><li>甲</li><li value="8">乙</li></ol><div>说明</div><ol start="3"><li value="6">丙</li><li>丁</li></ol>';
          const resumed = left.lastChild;
          const choose = title => {
            click('[data-list="ol"]');
            document.querySelector('.list-gallery [title="'+title+'"]')?.click();
          };
          sel.collapse(resumed.firstChild.firstChild,1);
          choose("继续上一编号");
          o.resume = resumed.start === 9 && !resumed.firstChild.hasAttribute("value") && sel.anchorOffset===1;
          choose("从 1 重新开始");
          o.restart = resumed.start === 1 && left.firstChild.start === 4;
          sel.collapse(resumed.lastChild.firstChild,0);
          choose("从 1 重新开始");
          o.midRestart = resumed.lastChild.value === 1 && rf.sanitizeHtml(left.innerHTML).includes('value="1"');
          choose("继续上一编号");
          o.midResume = !resumed.lastChild.hasAttribute("value") && right.textContent === 'untouched';
          left.innerHTML=""; sel.collapse(left,0);
          changeList(listTarget(),"ol",null,()=>{});
          o.empty = !!left.querySelector("ol>li>br");
          sel.setBaseAndExtent(left,0,right,1);
          o.cross = !listTarget();
          const store = await import("./js/store.js");
          const brush = () => {
            if (!document.querySelector('.fmt-more-pop [data-c="__brush"]')) click('[data-c="__more"]');
            document.querySelector('.fmt-more-pop [data-c="__brush"]').click();
          };
          left.innerHTML = '<strong><span style="color:#123456"><em>样式</em></span></strong>';
          left.focus(); sel.selectAllChildren(left);
          const depth = store.S.undo.length;
          store.S.redo.push({label:"brush-test"});
          brush();
          o.sample = rf.brushArmed() && store.S.undo.length === depth && store.S.redo.at(-1)?.label === "brush-test";
          if (store.S.redo.at(-1)?.label === "brush-test") store.S.redo.pop();
          left.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
          o.cancel = !rf.brushArmed();
          brush();
          right.focus(); sel.selectAllChildren(right);
          brush();
          const tn = document.createTreeWalker(right,NodeFilter.SHOW_TEXT).nextNode();
          const cs = getComputedStyle(tn.parentElement);
          o.painted = !rf.brushArmed() && cs.color === "rgb(18, 52, 86)" && Number(cs.fontWeight)>=600 && cs.fontStyle==="italic";
          right.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
          left.remove(); right.remove();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("list caret, stale selection, styles, paragraphs and toggle", all(lists.values()), lists))

        # 15. browser-extension clip protocol roundtrip + Android share hook
        proto = json.loads(c.ev("""(async function(){
          const cl = await import('./js/clipper.js');
          const html = cl.buildInkClipHtml({title:'测试 & 标题<1>', url:'https://example.com/a?b=1&c=2', html:'<article><h1>测试</h1><p>正文</p></article>', withImages:false});
          const back = cl.parseInkClipHtml(html);
          const o = {marker: html.startsWith('<!--INKNOTE-CLIP:1:'), title: back && back.title, url: back && back.url,
            htmlOk: !!back && back.html.includes('<h1>测试</h1>'), withImages: back && back.withImages,
            plain: cl.parseInkClipHtml('<p>hello</p>'), bad: cl.parseInkClipHtml('<!--INKNOTE-CLIP:1:!!!notbase64-->'),
            note: html.includes('测试 &amp; 标题') || html.includes('测试 &amp;amp; 标题')};
          const st = await import('./js/store.js');
          const before = Object.keys(st.S.db.pages).length;
          const ok = window.__inknoteShare('分享第一行\\n分享第二行', '分享标题');
          const pg = st.currentPage();
          o.share = {returned: ok, added: Object.keys(st.S.db.pages).length === before + 1, title: pg && pg.title,
            html: pg && pg.blocks[0] && pg.blocks[0].html};
          return JSON.stringify(o);
        })()""", True))
        checks.append(("browser extension clip protocol + Android share hook",
            proto.get("marker") and proto.get("title") == "测试 & 标题<1>" and proto.get("url") == "https://example.com/a?b=1&c=2"
            and proto.get("htmlOk") and proto.get("withImages") is False and proto.get("plain") is None and proto.get("bad") is None
            and proto.get("share", {}).get("returned") and proto["share"].get("added") and proto["share"].get("title") == "分享标题"
            and "分享第一行" in proto["share"].get("html", "") and "分享第二行" in proto["share"].get("html", ""), proto))

        # 16. Obsidian / Notion migration: markdown conversion + import/export dialog entries
        vault = json.loads(c.ev("""(async function(){
          const im = await import('./js/importers.js');
          const u = await import('./js/util.js'); u.closeModal();
          const md = `---\\ntitle: 迁移标题\\ntags: [a]\\n---\\n# 原H1\\n\\n第一段有 **加粗** 和 [[双链页]] 以及 ==高亮==。\\n\\n- [x] 已完成\\n- [ ] 待办二\\n\\n- 列表项\\n\\n1. 有序一\\n\\n> 引用一句\\n\\n\\x60\\x60\\x60js\\nconst x = 1;\\n\\x60\\x60\\x60\\n\\n![[pic.png|300]]\\n\\n![](attachments/x.png)\\n\\n| 名称 | 数值 |\\n| --- | --- |\\n| 甲 | 1 |\\n\\n---\\n收尾段落`;
          const resolve = (r) => ({'pic.png':'a1.png','attachments/x.png':'a2.png'}[String(r).replace(/^\\.\\//,'')] || '');
          const blocks = im.vaultMdToBlocks(md, resolve);
          const types = blocks.map(b=>b.type);
          const texts = blocks.filter(b=>b.type==='text').map(b=>b.html).join('\\n');
          const o = {types, title: im.vaultPageTitle('My Note abcdef0123456789abcdef0123456789.md', md),
            title2: im.vaultPageTitle('plain-name.md', '# Hello World\\nbody'),
            bold: texts.includes('<b>加粗</b>'), wikilink: texts.includes('[[双链页]]'), hl: texts.includes('ffe58a'),
            todo: blocks.find(b=>b.type==='todo')?.items || [],
            table: blocks.find(b=>b.type==='table')?.sheets?.[0]?.rows || [],
            imgs: blocks.filter(b=>b.type==='image').map(b=>b.asset),
            code: blocks.find(b=>b.type==='code')?.code || '', quote: texts.includes('引用一句'), ordered: /1\\./.test(texts),
            assets: im.collectPageAssets({blocks:[{type:'image',asset:'a.png'},{type:'combo',items:[{asset:'b.png'},{asset:'a.png'}]},{type:'todo'}]}),
            rw: im.rewriteVaultAssetLinks('![x](a.png) [f](b.zip)', ['a.png'])};
          document.querySelector('[data-menu="file"]').click(); await new Promise(r=>setTimeout(r,80));
          const items = [...document.querySelectorAll('#menu .ctx-item')];
          items.find(x=>(x.innerText||'').trim()==='导入…')?.click(); await new Promise(r=>setTimeout(r,160));
          o.importCards = [...document.querySelectorAll('#modal-body .tpl-name')].map(e=>e.textContent.trim()); u.closeModal();
          document.querySelector('[data-menu="file"]').click(); await new Promise(r=>setTimeout(r,80));
          [...document.querySelectorAll('#menu .ctx-item')].find(x=>(x.innerText||'').trim()==='导出…')?.click(); await new Promise(r=>setTimeout(r,160));
          o.exportCards = [...document.querySelectorAll('#modal-body .tpl-name')].map(e=>e.textContent.trim()); u.closeModal();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("Obsidian / Notion migration: markdown blocks + import/export entries",
            vault.get("title") == "迁移标题" and vault.get("title2") == "Hello World"
            and vault.get("bold") and vault.get("wikilink") and vault.get("hl") and vault.get("quote") and vault.get("ordered")
            and vault.get("todo") == [{"text": "已完成", "done": True}, {"text": "待办二", "done": False}]
            and vault.get("table") == [["名称", "数值"], ["甲", "1"]] and vault.get("imgs") == ["a1.png", "a2.png"]
            and vault.get("code") == "const x = 1;" and vault.get("assets") == ["a.png", "b.png"]
            and vault.get("rw") == "![x](attachments/a.png) [f](b.zip)"
            and any("Obsidian" in x for x in vault.get("importCards", [])) and any("Notion" in x for x in vault.get("importCards", []))
            and any("Obsidian" in x for x in vault.get("exportCards", [])), vault))

        # 17. font size controls on main bar: A- / 字号(显示当前值) / A+ 放大缩小一号
        fs = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const ed = document.querySelector('.b-text[contenteditable]'); ed.focus();
          ed.innerHTML = '字号测试文字'; ed.dispatchEvent(new Event('input', {bubbles:true}));
          const r = document.createRange(); r.selectNodeContents(ed);
          const s = getSelection(); s.removeAllRanges(); s.addRange(r);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,220));
          const row = document.querySelector('#fmt-row');
          const sel = row.querySelector('select[data-f="size"]');
          const up = row.querySelector('.fmt-btn[data-c="__sizeUp"]');
          const dn = row.querySelector('.fmt-btn[data-c="__sizeDown"]');
          const o = {hasUp: !!up, hasDown: !!dn, hasSel: !!sel, upText: up && up.textContent.trim(), downText: dn && dn.textContent.trim()};
          if (!up || !dn || !sel) return JSON.stringify(o);
          const pick = () => { const t = ed.innerHTML; const i = t.lastIndexOf('font-size:'); return i < 0 ? null : parseFloat(t.slice(i + 10)); };
          o.before = sel.value;
          up.click(); await new Promise(r=>setTimeout(r,80));
          o.upHtml = ed.innerHTML; o.upPx = pick(); o.upVal = sel.value;
          dn.click(); await new Promise(r=>setTimeout(r,80));
          o.downHtml = ed.innerHTML; o.downPx = pick(); o.downVal = sel.value;
          // 插入符号命令此前受 CSP 影响：内联 style 属性确保仍能生成
          if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("font size: A- / current size select / A+ step buttons",
            fs.get("hasUp") and fs.get("hasDown") and fs.get("hasSel") and fs.get("upText") == "A+" and fs.get("downText") == "A−"
            and fs.get("upPx") is not None and fs.get("downPx") is not None and fs.get("downPx", 0) < fs.get("upPx", 0)
            and str(fs.get("upPx")) == str(fs.get("upVal")) and str(fs.get("downPx")) == str(fs.get("downVal")), fs))

        # 18. theme / template packs: parse, sanitize, apply, share code, settings UI, cleanup
        packs = json.loads(c.ev("""(async function(){
          const P = await import('./js/packs.js');
          const S = await import('./js/store.js');
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          const o = {};
          const tpack = {format:'inknote-theme', version:1, name:'测试主题', author:'测试', light:{primary:'#123456', surface:'#f0f4ff'}, dark:{primary:'#abcdef'}};
          const sum = P.applyPack(P.parsePackText(JSON.stringify(tpack)));
          S.applyTheme('light');
          o.lightVar = getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim();
          S.applyTheme('dark');
          o.darkVar = getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim();
          const code = P.encodeShareCode(tpack);
          o.codePrefix = code.startsWith('INKNOTE-PACK1:');
          let back = null, badRejected = false;
          try { back = P.parsePackText(code); } catch (e) { o.codeErr = String(e.message); }
          o.backTheme = back && back.themes && back.themes[0] && back.themes[0].name;
          try { P.parsePackText(JSON.stringify({format:'inknote-theme', name:'bad', light:{primary:'url(javascript:1)'}})); } catch (e) { badRejected = e.message.indexOf('颜色') >= 0; }
          o.badRejected = badRejected;
          const tp = {format:'inknote-tplpack', version:1, name:'测试模板包', templates:[{format:'inknote-template', id:'t1', name:'测试模板', blocks:[
            {type:'text', w:640, html:'<b onclick="x()">标题</b><script>alert(1)</script><a href="javascript:alert(1)">坏链</a><a href="https://example.com">好链</a><span style="color:#ff0000;position:fixed">红字</span>'},
            {type:'todo', items:[{text:'待办一', done:false}, {text:'待办二', done:true}]},
            {type:'table', sheets:[{name:'S', cols:2, rows:[['名称','值'],['甲','1']]}]},
            {type:'code', lang:'js', code:'const x = 1;'},
            {type:'image', asset:'a.png'}
          ]}]};
          const sum2 = P.applyPack(P.parsePackText(JSON.stringify(tp)));
          const tpl = S.S.db.prefs.customTemplates.find(x => x.id === 't1');
          o.tplBlocks = tpl ? tpl.blocks.map(b => b.type) : [];
          o.tplHtml = tpl && tpl.blocks[0] ? tpl.blocks[0].html : '';
          o.tplSanitized = !/onclick|script|javascript:/i.test(o.tplHtml) && o.tplHtml.indexOf('https://example.com') >= 0 && (o.tplHtml.indexOf('#ff0000') >= 0 || o.tplHtml.indexOf('rgb(255, 0, 0)') >= 0) && !/position/.test(o.tplHtml);
          o.instantiated = tpl ? P.instantiateTemplate(tpl).every(b => !!b.id) && P.instantiateTemplate(tpl).length === 4 : false;
          const fakePage = {id:'x', title:'测试页', blocks:[{type:'text', w:600, html:'<b>hello</b>'}, {type:'image', asset:'a'}, {type:'todo', items:[{text:'a', done:false}]}]};
          const tdata = P.pageToTemplateData('页面转模板', fakePage);
          o.pageTplName = tdata.name; o.pageTplBlocks = tdata.blocks.length;
          S.applyTheme('light');
          const st = await import('./js/settings.js'); st.openSettings();
          await new Promise(r => setTimeout(r, 120));
          document.querySelector('.set-tab[data-tab="appearance"]')?.click();
          await new Promise(r => setTimeout(r, 160));
          o.chips = document.querySelectorAll('.theme-chip').length;
          o.importBtn = !!document.querySelector('[data-theme-import]');
          o.codeBtn = !!document.querySelector('[data-theme-code]');
          o.codeInBtn = !!document.querySelector('[data-theme-code-in]');
          o.exportBtn = !!document.querySelector('[data-theme-export]');
          u.closeModal();
          S.S.db.prefs.themeLibrary = []; S.S.db.prefs.customThemeId = ''; S.S.db.prefs.customTemplates = [];
          S.applyTheme('light');
          o.cleanedVar = getComputedStyle(document.documentElement).getPropertyValue('--md-primary').trim();
          o.sum = [sum.themeCount, sum2.templateCount];
          return JSON.stringify(o);
        })()""", True))
        checks.append(("theme / template packs: validate + apply + share code + sanitize + settings UI",
            packs.get("lightVar") == "#123456" and packs.get("darkVar") == "#abcdef"
            and packs.get("codePrefix") and packs.get("backTheme") == "测试主题" and packs.get("badRejected")
            and packs.get("tplBlocks") == ["text", "todo", "table", "code"] and packs.get("tplSanitized")
            and packs.get("instantiated") and packs.get("pageTplName") == "页面转模板" and packs.get("pageTplBlocks") == 2
            and packs.get("chips", 0) >= 2 and packs.get("importBtn") and packs.get("codeBtn") and packs.get("codeInBtn") and packs.get("exportBtn")
            and packs.get("sum") == [1, 1] and packs.get("cleanedVar") != "#123456", packs))

        # 19. editable grid table: drag any cell border to resize column width / row height
        grid = json.loads(c.ev("""(async function(){
          const G = await import('./js/grid.js');
          const host = document.createElement('div'); host.style.cssText='position:fixed;left:10px;top:10px;width:600px;z-index:99999;background:#fff';
          document.body.appendChild(host);
          const b = {id:'gtest', type:'grid', rows:[['名称','数量','备注'],['甲','1','x'],['乙','2','y']], cols:3, headerRow:true, widths:[], heights:[]};
          G.renderGridBlock(b, host);
          const table = host.querySelector('.b-grid');
          const td = table.querySelector('tbody tr td[data-c="0"]');
          const rc = td.getBoundingClientRect();
          const o = {cols: table.querySelectorAll('colgroup col').length, grips: table.querySelectorAll('.grid-col-grip,.grid-row-grip').length,
            resetBtn: !!host.querySelector('[data-g="reset-size"]'), tip: !!host.querySelector('.grid-tip')};
          // hover near right border of first cell -> col-resize cursor + guide line
          td.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, clientX:rc.right-2, clientY:rc.top+12, pointerId:1}));
          o.cursor = td.style.cursor;
          o.hoverGuide = !!document.querySelector('.grid-guide');
          // drag right border +60px
          td.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, clientX:rc.right-2, clientY:rc.top+12, pointerId:1}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, clientX:rc.right+58, clientY:rc.top+12, pointerId:1}));
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, clientX:rc.right+58, clientY:rc.top+12, pointerId:1}));
          o.widths = (b.widths || []).slice();
          o.col0Style = table.querySelectorAll('colgroup col')[0].style.width;
          o.tableW = table.style.width;
          // drag bottom border of first cell +40px (row height)
          const rc2 = td.getBoundingClientRect();
          td.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, clientX:rc2.left+30, clientY:rc2.bottom-2, pointerId:2}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, clientX:rc2.left+30, clientY:rc2.bottom+38, pointerId:2}));
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, clientX:rc2.left+30, clientY:rc2.bottom+38, pointerId:2}));
          o.heights = (b.heights || []).slice();
          o.tr0Height = table.querySelector('tbody tr').style.height;
          o.guideGone = !document.querySelector('.grid-guide');
          // reset size button
          host.querySelector('[data-g="reset-size"]').click();
          o.afterReset = {widths:b.widths, heights:b.heights, col0:host.querySelector('.b-grid colgroup col').style.width, tr:host.querySelector('.b-grid tbody tr').style.height || ''};
          host.remove();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("editable grid: drag any cell border to resize column width & row height + reset",
            grid.get("cols") == 3 and grid.get("grips") == 0 and grid.get("resetBtn") and grid.get("tip")
            and grid.get("cursor") == "col-resize" and grid.get("hoverGuide")
            and isinstance(grid.get("widths"), list) and len(grid.get("widths", [])) == 3
            and grid["widths"][0] == grid["widths"][1] + 60 and grid["widths"][2] == grid["widths"][1]
            and grid.get("col0Style") == f"{grid['widths'][0]}px" and grid.get("tableW") == f"{sum(grid['widths'])}px"
            and isinstance(grid.get("heights"), list) and grid["heights"][0] >= 60 and grid.get("tr0Height") == f"{grid['heights'][0]}px"
            and grid.get("guideGone")
            and grid.get("afterReset", {}).get("widths") == [] and grid["afterReset"].get("heights") == []
            and grid["afterReset"].get("col0") == "" and grid["afterReset"].get("tr") == "", grid))


        # 20. repeated A+ / A- on a multi-line selection: update spans in place, never nest (v1.3.58)
        step_case = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const ed = document.querySelector('.b-text[contenteditable]'); ed.focus();
          ed.style.width = '';
          ed.closest('.block').style.width = '160px';
          ed.innerHTML = '支付宝 <div>简历 4块左右一</div>';
          ed.dispatchEvent(new Event('input', {bubbles:true}));
          const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT), ns = []; let n; while (n = w.nextNode()) ns.push(n);
          const a = ns.find(x => x.data.indexOf('支付') >= 0), b = ns.find(x => x.data.indexOf('简历') >= 0);
          const r = document.createRange(); r.setStart(a, 0); r.setEnd(b, b.data.length);
          const s = getSelection(); s.removeAllRanges(); s.addRange(r);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,220));
          const row = document.querySelector('#fmt-row');
          const sel = row.querySelector('select[data-f="size"]');
          const up = row.querySelector('.fmt-btn[data-c="__sizeUp"]');
          const dn = row.querySelector('.fmt-btn[data-c="__sizeDown"]');
          const px = () => { const sel2 = getSelection(); const node = sel2.anchorNode; const el = node.nodeType === 1 ? node : node.parentElement; return Math.round(parseFloat(getComputedStyle(el).fontSize) * 10) / 10; };
          const o = {startVal: sel.value, startPx: px(), upSeq: [], dnSeq: [], spanCounts: [], htmlLens: [], barVals: []};
          for (let i = 0; i < 6; i++) { up.click(); await new Promise(r=>setTimeout(r,70)); o.upSeq.push(px()); o.spanCounts.push(ed.querySelectorAll('span').length); o.htmlLens.push(ed.innerHTML.length); o.barVals.push(sel.value); }
          o.htmlUp = ed.innerHTML;
          for (let i = 0; i < 6; i++) { dn.click(); await new Promise(r=>setTimeout(r,70)); o.dnSeq.push(px()); o.spanCounts.push(ed.querySelectorAll('span').length); o.htmlLens.push(ed.innerHTML.length); o.barVals.push(sel.value); }
          o.endPx = px();
          o.invalidNest = !!ed.querySelector('span div, span p, span li, span h1, span h2, span h3');
          o.selKept = String(getSelection()).replace(/\\s+/g, '') === '支付宝简历4块左右一';
          o.blockW = Math.round(ed.closest('.block').getBoundingClientRect().width);
          o.htmlDown = ed.innerHTML;
          return JSON.stringify(o);
        })()""", True))
        up_ok = all(b > a for a, b in zip([step_case.get("startPx")] + step_case.get("upSeq", [])[:-1], step_case.get("upSeq", [])))
        dn_ok = all(b < a for a, b in zip(step_case.get("dnSeq", []), step_case.get("dnSeq", [])[1:])) and step_case.get("endPx", 99) < step_case.get("upSeq", [999])[-1] if step_case.get("dnSeq") else False
        checks.append(("font A+/A- repeat: in-place update, no span nesting, steps strictly monotonic",
            up_ok and dn_ok and step_case.get("startVal") == str(int(step_case.get("startPx", 0)))
            and step_case.get("spanCounts") and max(step_case["spanCounts"]) <= 4 and len(set(step_case["spanCounts"])) == 1
            and step_case.get("htmlLens") and max(step_case["htmlLens"]) - min(step_case["htmlLens"]) < 120
            and all(str(int(float(v))) == v for v in step_case.get("barVals", []))
            and not step_case.get("invalidNest") and step_case.get("selKept"), step_case))

        # 21. legacy 49-nested-span html is repaired automatically and keeps effective 12px
        messy = "<span style=\"font-size: 16px;\"><span style=\"font-size: 18px;\"><span style=\"font-size: 20px;\"><span style=\"font-size: 24px;\"><span style=\"font-size: 28px;\"><span style=\"font-size: 24px;\"><span style=\"font-size: 20px;\"><span style=\"font-size: 18px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"></span></span></span></span></span><span style=\"font-size: 10px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span></span><span style=\"font-size: 10px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 18px;\"><span style=\"font-size: 20px;\"><span style=\"font-size: 24px;\"><span style=\"font-size: 28px;\"><span style=\"font-size: 24px;\"><span style=\"font-size: 20px;\"><span style=\"font-size: 18px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 10px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 16px;\"><span style=\"font-size: 14px;\"><span style=\"font-size: 12px;\">\u652f\u4ed8\u5b9d <div>\u7b80\u5386 4\u5757\u5de6\u53f3\u4e00</div></span></span></span></span></span><div>\u4e2a</div></span><div></div></span><div></div></span></span></span></span></span></span></span></span></span></span></span></span></span><div></div><div></div></span></span></span></span><div><br></div>"
        sane = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const clean = B.decorate(%s);
          const host = document.createElement('div');
          host.style.cssText = 'position:fixed;left:-9999px;top:0;font-family:SimSun;font-size:14px';
          host.innerHTML = clean; document.body.appendChild(host);
          const spans = [...host.querySelectorAll('span')];
          const bad = spans.some(s => s.querySelector('div,p,li,table'));
          const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT), firsts = [];
          let n; while ((n = walker.nextNode())) { if (n.data.indexOf('支付') >= 0) firsts.push(getComputedStyle(n.parentElement).fontSize); if (n.data.indexOf('简历') >= 0) firsts.push(getComputedStyle(n.parentElement).fontSize); }
          const o = {html: clean, spans: spans.length, bad: bad, px: firsts, text: host.textContent.replace(/\\s+/g, '')};
          host.remove();
          return JSON.stringify(o);
        })()""" % json.dumps(messy), True))
        checks.append(("legacy 49-span html sanitized: no span>div, effective 12px preserved",
            sane.get("spans", 99) <= 8 and not sane.get("bad") and sane.get("px") == ["12px", "12px"]
            and sane.get("text") == "支付宝简历4块左右一个", {k: v for k, v in sane.items() if k != "html"}))


        # 22. new page stays in the CURRENT section even when prefs.defaultSectionId points elsewhere (v1.3.59)
        news = json.loads(c.ev("""(async function(){
          const store = await import('./js/store.js');
          const ui = await import('./js/ui.js');
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const S = store.S;
          const cur = S.sectionId;
          const curSec = store.getSection(cur);
          // Fresh workspaces have only one section. Create a separate fallback for this test.
          const other = store.createSection(store.notebookOfSection(cur).id, '测试默认分区');
          const prevDef = S.db.prefs.defaultSectionId || '';
          S.db.prefs.defaultSectionId = other.id;
          const curBefore = curSec.pages.length, otherBefore = other.pages.length;
          const curPageBefore = S.pageId;
          document.querySelector('#btn-new-page').click();
          await new Promise(r=>setTimeout(r,260));
          const created = S.db.pages[S.pageId];
          const o = {cur, other: other.id, curName: curSec.name, otherName: other.name,
                     createdSec: created && created.sectionId, createdTitle: created && created.title,
                     isTop: curSec.pages[0] === S.pageId, curDelta: curSec.pages.length - curBefore,
                     otherDelta: other.pages.length - otherBefore, sectionNow: S.sectionId,
                     pageChanged: S.pageId !== curPageBefore};
          // fallback: only when there is no valid current section
          const keep = S.sectionId;
          S.sectionId = null; o.fbNull = ui.preferredSectionId();
          S.sectionId = 'sec_does_not_exist'; o.fbBad = ui.preferredSectionId();
          S.sectionId = keep; o.fbCur = ui.preferredSectionId();
          S.db.prefs.defaultSectionId = prevDef;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("new page lands in current section (defaultSectionId only as fallback when no section)",
            news.get("cur") and news.get("other") and news.get("cur") != news.get("other")
            and news.get("createdSec") == news.get("cur") and news.get("createdSec") != news.get("other")
            and news.get("sectionNow") == news.get("cur") and news.get("curDelta") == 1 and news.get("otherDelta") == 0
            and news.get("isTop") and news.get("pageChanged") and news.get("createdTitle") == "无标题页面"
            and news.get("fbNull") == news.get("other") and news.get("fbBad") == news.get("other")
            and news.get("fbCur") == news.get("cur"), news))

        # 23. v1.3.60: flow (linear) view, quick-capture bar, compact mobile format bar, auto-title keeps selection
        v60 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const o = {};
          let page = S.db.pages[S.pageId];
          if (!page.blocks.length) {
            B.addBlock("text", {x: 0, y: 320}, {html: "流式测试 B", focus: false});
            B.addBlock("text", {x: 0, y: 40}, {html: "流式测试 A", focus: false});
          }
          page = S.db.pages[S.pageId];
          B.setLayout("flow");
          await new Promise(r=>setTimeout(r,120));
          const box = document.querySelector('#blocks');
          const blocks = [...box.querySelectorAll('.block')];
          const expected = page.blocks.slice().sort((a,b)=>((a.y||0)-(b.y||0))||((a.x||0)-(b.x||0))).map(b=>b.id);
          o.flowClass = document.body.dataset.layout;
          o.isFlow = B.isFlowLayout();
          o.display = getComputedStyle(box).display;
          o.firstPos = blocks.length ? getComputedStyle(blocks[0]).position : null;
          o.orderOk = JSON.stringify(blocks.map(e=>e.dataset.id)) === JSON.stringify(expected);
          o.prefFlow = S.db.prefs.layout;
          o.btnOn = document.querySelector('#btn-layout')?.classList.contains('is-on');
          const b0 = page.blocks[0];
          const el0 = box.querySelector('.block[data-id="' + b0.id + '"]');
          const x0 = b0.x || 0, y0 = b0.y || 0;
          const rc = el0.getBoundingClientRect();
          el0.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, clientX:rc.left+6, clientY:rc.top+6, pointerId:7, pointerType:'mouse'}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, clientX:rc.left+80, clientY:rc.top+90, pointerId:7, pointerType:'mouse'}));
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, clientX:rc.left+80, clientY:rc.top+90, pointerId:7, pointerType:'mouse'}));
          o.ghostDrag = ((b0.x || 0) !== x0) || ((b0.y || 0) !== y0);
          B.setLayout("canvas");
          await new Promise(r=>setTimeout(r,120));
          o.backClass = document.body.dataset.layout || '';
          o.backPos = getComputedStyle(box.querySelector('.block')).position;
          o.prefCanvas = S.db.prefs.layout;
          o.btnOff = !document.querySelector('#btn-layout')?.classList.contains('is-on');
          const before = page.blocks.length;
          const qi = document.querySelector('#quick-input');
          qi.value = '手机速记一条';
          qi.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
          await new Promise(r=>setTimeout(r,180));
          const last = page.blocks[page.blocks.length - 1];
          o.quickAdded = page.blocks.length - before;
          o.quickLast = last && last.type === 'text' && /手机速记一条/.test(last.html || '');
          o.quickCleared = qi.value === '';
          const mbar = document.querySelector('#m-fmt');
          o.mBtns = mbar.querySelectorAll('.fmt-btn').length;
          o.mSels = mbar.querySelectorAll('.fmt-sel').length;
          o.mHasMore = !!mbar.querySelector('[data-c="__more"]');
          o.mHasInk = !!mbar.querySelector('[data-c="ink"]');
          o.mNoHilite = !mbar.querySelector('[data-c="hilite"]');
          // 自动补标题发出的 page(autoTitle) 事件不得重绘画布：焦点与选区必须保持
          const edm = document.querySelector('.b-text[contenteditable]');
          edm.focus();
          const rgm = document.createRange(); rgm.selectNodeContents(edm);
          const slm = getSelection(); slm.removeAllRanges(); slm.addRange(rgm);
          store.emit('page', {opts: {autoTitle: true}});
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,220));
          o.selKept = document.activeElement === edm && String(getSelection()).length > 0;
          const moreBtn = document.querySelector('#fmt-row [data-c="__more"]');
          o.moreEnabled = !!moreBtn && !moreBtn.disabled;
          moreBtn?.click();
          const pop = document.querySelector('.fmt-more-pop');
          o.moreStyle = !!pop && !!pop.querySelector('select[data-f="block"]');
          o.moreHilite = !!pop && !!pop.querySelector('[data-c="hilite"]');
          o.moreInk = !!pop && !!pop.querySelector('[data-c="ink"]');
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.60 flow view + quick capture + compact mobile format bar + auto-title keeps selection",
            v60.get("flowClass") == "flow" and v60.get("isFlow") and v60.get("display") == "flex"
            and v60.get("firstPos") == "relative" and v60.get("orderOk") and v60.get("prefFlow") == "flow" and v60.get("btnOn")
            and not v60.get("ghostDrag")
            and v60.get("backClass") == "" and v60.get("backPos") == "absolute" and v60.get("prefCanvas") == "canvas" and v60.get("btnOff")
            and v60.get("quickAdded") == 1 and v60.get("quickLast") and v60.get("quickCleared")
            and v60.get("selKept") and v60.get("moreEnabled")
            and v60.get("mBtns") == 7 and v60.get("mSels") == 1 and v60.get("mHasMore") and v60.get("mHasInk") and v60.get("mNoHilite")
            and v60.get("moreStyle") and v60.get("moreHilite") and v60.get("moreInk"), v60))

        # 24. v1.3.61 fragments: quick inbox target, timeline view, organize into new page
        v61 = json.loads(c.ev("""(async function(){
          const frag = await import('./js/fragments.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,100));
          const o = {};
          const curPage = store.currentPage(); const curId = S.pageId; const curBefore = curPage.blocks.length;
          const inbox = store.quickInboxPage();
          o.inboxCreated = !!inbox && inbox.title === '速记箱' && !!store.getSection(inbox.sectionId);
          o.noJump = S.pageId === curId;
          const inBefore = inbox ? inbox.blocks.length : -1;
          S.db.prefs.quickTarget = 'inbox';
          const qi = document.querySelector('#quick-input'); qi.value = '碎片甲';
          qi.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
          await new Promise(r=>setTimeout(r,160));
          o.inboxDelta = inbox.blocks.length - inBefore;
          o.inboxText = /碎片甲/.test(inbox.blocks[inbox.blocks.length-1].html||'');
          o.curUntouched = curPage.blocks.length === curBefore && S.pageId === curId;
          S.db.prefs.quickTarget = 'page';
          qi.value = '碎片乙'; qi.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
          await new Promise(r=>setTimeout(r,160));
          o.pageDelta = curPage.blocks.length - curBefore;
          frag.openFragmentTimeline();
          await new Promise(r=>setTimeout(r,90));
          const modal = document.querySelector('#modal-overlay');
          o.tlOpen = !modal.hidden && /时间线速记/.test(document.querySelector('#modal-title').textContent);
          const items = [...document.querySelectorAll('.frag-list .frag-item')];
          o.tlItems = items.length;
          o.tlHasInbox = items.some(x => /碎片甲/.test(x.textContent));
          o.tlHasCur = items.some(x => /碎片乙/.test(x.textContent));
          const first = items[0]; const targetPage = first.dataset.goto; first.click();
          await new Promise(r=>setTimeout(r,220));
          o.tlNavigated = S.pageId === targetPage && modal.hidden;
          const page = store.currentPage();
          page.blocks = page.blocks.filter(b=>b.type!=='text' && b.type!=='combo');
          page.blocks.push({id:'b_org1', type:'text', x:0, y:200, html:'整理块二'});
          page.blocks.push({id:'b_org2', type:'text', x:0, y:10, html:'<b>整理块一</b>'});
          page.title = '速记箱测试';
          frag.openOrganizeFragments();
          await new Promise(r=>setTimeout(r,110));
          o.orgOpen = !modal.hidden && !!document.querySelector('#org-title');
          o.orgDefTitle = document.querySelector('#org-title')?.value;
          document.querySelector('#org-title').value = '归位测试页';
          const pageCountBefore = Object.keys(S.db.pages).length;
          document.querySelector('#modal-foot [data-k="ok"]').click();
          await new Promise(r=>setTimeout(r,260));
          const np = S.db.pages[S.pageId];
          o.newPage = {title: np && np.title, added: Object.keys(S.db.pages).length - pageCountBefore, html: np && np.blocks[0] && np.blocks[0].html};
          o.mergedOrder = !!o.newPage.html && o.newPage.html.indexOf('整理块一') >= 0 && o.newPage.html.indexOf('整理块一') < o.newPage.html.indexOf('整理块二');
          o.srcCleared = page.blocks.filter(b=>b.type==='text').length === 0;
          o.modalClosed = modal.hidden;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.61 fragments: quick inbox target, timeline modal, organize into new page",
            v61.get("inboxCreated") and v61.get("noJump") and v61.get("inboxDelta") == 1 and v61.get("inboxText") and v61.get("curUntouched")
            and v61.get("pageDelta") == 1
            and v61.get("tlOpen") and v61.get("tlItems", 0) >= 2 and v61.get("tlHasInbox") and v61.get("tlHasCur") and v61.get("tlNavigated")
            and v61.get("orgOpen") and v61.get("orgDefTitle") == "速记箱测试 · 整理"
            and v61.get("newPage", {}).get("title") == "归位测试页" and v61.get("newPage", {}).get("added") == 1
            and v61.get("mergedOrder") and v61.get("srcCleared") and v61.get("modalClosed"), v61))

        # 25. v1.3.62 whiteboard: marquee multi-select, group drag, smart guides, align/distribute, group
        v62 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,100));
          const o = {};
          B.setLayout('canvas');
          const page = store.currentPage();
          page.blocks = [];
          S.selBlock = null; S.selBlocks = [];
          B.renderCanvas();
          await new Promise(r=>setTimeout(r,60));
          B.addBlock('text', {x:20, y:40}, {html:'白板块一'});
          B.addBlock('text', {x:300, y:140}, {html:'白板块二'});
          B.addBlock('text', {x:120, y:280}, {html:'白板块三'});
          await new Promise(r=>setTimeout(r,120));
          const blocks = page.blocks.slice();
          const b1 = blocks[0], b2 = blocks[1], b3 = blocks[2];
          const rectOf = (b) => document.querySelector('.block[data-id="' + b.id + '"]').getBoundingClientRect();
          // --- marquee select all three ---
          const sheet = document.querySelector('#sheet');
          const W = window.innerWidth, H = window.innerHeight;
          sheet.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, pointerType:'mouse', pointerId:11, clientX:4, clientY:4}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, pointerId:11, clientX:W-4, clientY:H-4}));
          o.marqueeShown = !!document.querySelector('.marquee');
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:11, clientX:W-4, clientY:H-4}));
          await new Promise(r=>setTimeout(r,60));
          o.marqSel = (S.selBlocks || []).slice();
          o.marqActive = document.querySelectorAll('.block.is-active').length;
          const bar = document.getElementById('sel-bar');
          o.barShown = !!bar && !bar.hidden && !!bar.querySelector('[data-sb="group"]');
          // --- distribute horizontally (gaps equal) + align left/top ---
          const offW = (b) => document.querySelector('.block[data-id="' + b.id + '"]').offsetWidth;
          B.alignSelection('hdist');
          await new Promise(r=>setTimeout(r,60));
          const sortedX = [...blocks].sort((a,b)=>a.x-b.x);
          const gaps = [];
          for (let i = 1; i < sortedX.length; i++) gaps.push(sortedX[i].x - (sortedX[i-1].x + offW(sortedX[i-1])));
          o.gaps = gaps; o.distOk = gaps.length === 2 && Math.abs(gaps[0] - gaps[1]) <= 2;
          B.alignSelection('left');
          await new Promise(r=>setTimeout(r,50));
          o.leftAligned = new Set(blocks.map(b=>b.x)).size === 1 && blocks[0].x === 20;
          B.alignSelection('top');
          await new Promise(r=>setTimeout(r,50));
          o.topAligned = new Set(blocks.map(b=>b.y)).size === 1 && blocks[0].y === 40;
          // --- group / auto select / ungroup ---
          B.groupSelected();
          await new Promise(r=>setTimeout(r,80));
          o.grouped = blocks.every(b=>!!b.group) && new Set(blocks.map(b=>b.group)).size === 1 && document.querySelectorAll('.block.is-grouped').length === 3;
          B.selectBlock(b2.id);
          await new Promise(r=>setTimeout(r,40));
          o.groupSel = (S.selBlocks || []).length === 3;
          B.ungroupSelected();
          await new Promise(r=>setTimeout(r,80));
          o.ungrouped = blocks.every(b=>!b.group) && document.querySelectorAll('.block.is-grouped').length === 0;
          // reset positions for drag tests
          B.selectBlocks([]);
          b1.x = 20; b1.y = 40; b2.x = 300; b2.y = 140; b3.x = 120; b3.y = 280;
          B.renderCanvas();
          await new Promise(r=>setTimeout(r,80));
          // --- multi-drag moves both selected blocks by same delta ---
          B.selectBlocks([b1.id, b2.id]);
          await new Promise(r=>setTimeout(r,40));
          const e1 = document.querySelector('.block[data-id="' + b1.id + '"]');
          const r1 = e1.getBoundingClientRect();
          e1.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, pointerType:'mouse', pointerId:12, clientX:r1.left+6, clientY:r1.top+6}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, pointerId:12, clientX:r1.left+6+47, clientY:r1.top+6+23}));
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:12, clientX:r1.left+6+47, clientY:r1.top+6+23}));
          await new Promise(r=>setTimeout(r,70));
          const d1x = b1.x - 20, d2x = b2.x - 300, d1y = b1.y - 40, d2y = b2.y - 140;
          o.multiDrag = {d1x, d2x, d1y, d2y, sameX: Math.abs(d1x - d2x) <= 1, sameY: Math.abs(d1y - d2y) <= 1, moved: d1x > 20 && d1y > 5, sel: (S.selBlocks||[]).length, active: document.querySelectorAll('.block.is-active').length};
          // --- single drag snaps to another block's edge + guide line ---
          b3.x = b1.x + 60; b3.y = 300;
          B.selectBlocks([b3.id]);
          B.renderCanvas();
          await new Promise(r=>setTimeout(r,80));
          const e3 = document.querySelector('.block[data-id="' + b3.id + '"]');
          const r3 = e3.getBoundingClientRect();
          e3.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, pointerType:'mouse', pointerId:13, clientX:r3.left+6, clientY:r3.top+6}));
          document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, pointerId:13, clientX:r3.left+6-57, clientY:r3.top+6}));
          await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
          const guideDuring = !!document.querySelector('.snap-guide.v');
          document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:13, clientX:r3.left+6-57, clientY:r3.top+6}));
          await new Promise(r=>setTimeout(r,60));
          o.snap = {guideDuring, aligned: Math.abs(b3.x - b1.x) <= 1, guideCleared: !document.querySelector('.snap-guide')};
          // --- multi delete ---
          B.selectBlocks([b1.id, b2.id]);
          await new Promise(r=>setTimeout(r,40));
          B.deleteSelected();
          await new Promise(r=>setTimeout(r,70));
          o.deleted = page.blocks.length === 1 && page.blocks[0].id === b3.id;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.62 whiteboard: marquee, multi-drag, smart guides, align/distribute, group, multi-delete",
            v62.get("marqueeShown") and len(v62.get("marqSel", [])) == 3 and v62.get("marqActive") == 3 and v62.get("barShown")
            and v62.get("distOk") and v62.get("leftAligned") and v62.get("topAligned")
            and v62.get("grouped") and v62.get("groupSel") and v62.get("ungrouped")
            and v62.get("multiDrag", {}).get("moved") and v62.get("multiDrag", {}).get("sameX") and v62.get("multiDrag", {}).get("sameY")
            and v62.get("multiDrag", {}).get("sel") == 2 and v62.get("multiDrag", {}).get("active") == 2
            and v62.get("snap", {}).get("guideDuring") and v62.get("snap", {}).get("aligned") and v62.get("snap", {}).get("guideCleared")
            and v62.get("deleted"), v62))

        # 26. v1.3.63 timeline filters: keyword search, tag filter, scope (quick / inbox)
        v63 = json.loads(c.ev("""(async function(){
          const frag = await import('./js/fragments.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,100));
          const o = {};
          const page = store.currentPage();
          const B = await import('./js/blocks.js');
          const inboxPg = store.quickInboxPage();
          if (inboxPg && !inboxPg.blocks.some(b=>/速记箱碎片/.test(b.html||''))) B.appendTextToPage(inboxPg, '<div>速记箱碎片</div>');
          page.tags = ['回顾标签'];
          if (!page.blocks.some(b=>b.type==='text' && /白板块三|碎片回顾/.test(b.html||''))) {
            page.blocks.push({id:'b_t26', type:'text', x:0, y:0, html:'白板块三'});
          }
          if (!page.blocks.some(b=>/白板块三/.test(b.html||''))) page.blocks.push({id:'b_t26b', type:'text', x:0, y:40, html:'白板块三'});
          const modal = document.querySelector('#modal-overlay');
          frag.openFragmentTimeline();
          await new Promise(r=>setTimeout(r,160));
          const q = document.querySelector('#frag-q'), scope = document.querySelector('#frag-scope'), list = document.querySelector('#frag-list');
          o.controls = !!q && !!scope && scope.options.length === 3 && !!document.querySelector('#frag-tags .frag-tag');
          const base = list.querySelectorAll('.frag-item').length;
          o.base = base;
          q.value = '白板块三'; q.dispatchEvent(new Event('input', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          o.searchItems = list.querySelectorAll('.frag-item').length;
          o.searchOk = o.searchItems === 1 && /白板块三/.test(list.querySelector('.frag-text').textContent);
          q.value = '不存在的碎片xyz'; q.dispatchEvent(new Event('input', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          o.emptyState = list.querySelectorAll('.frag-item').length === 0 && !!list.querySelector('.frag-empty');
          q.value = ''; q.dispatchEvent(new Event('input', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          const tagBtn = [...document.querySelectorAll('#frag-tags .frag-tag')].find(b=>b.dataset.tag === '回顾标签');
          o.hasTag = !!tagBtn;
          tagBtn?.click();
          await new Promise(r=>setTimeout(r,50));
          o.tagItems = list.querySelectorAll('.frag-item').length;
          o.tagOn = !!document.querySelector('#frag-tags .frag-tag.is-on[data-tag="回顾标签"]');
          o.tagOk = o.tagItems === 1 && /白板块三/.test(list.querySelector('.frag-text').textContent);
          document.querySelector('#frag-tags .frag-tag[data-tag=""]').click();
          await new Promise(r=>setTimeout(r,50));
          scope.value = 'quick'; scope.dispatchEvent(new Event('change', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          o.quickItems = list.querySelectorAll('.frag-item').length;
          o.quickAllFromBox = o.quickItems >= 1 && [...list.querySelectorAll('.frag-src')].every(x=>/速记箱/.test(x.textContent));
          scope.value = 'inbox'; scope.dispatchEvent(new Event('change', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          o.inboxItems = list.querySelectorAll('.frag-item').length;
          scope.value = 'all'; scope.dispatchEvent(new Event('change', {bubbles:true}));
          await new Promise(r=>setTimeout(r,50));
          o.hintOk = /共 \\d+ 条碎片/.test(document.querySelector('#frag-hint').textContent);
          o.afterAll = list.querySelectorAll('.frag-item').length === base;
          o.modalOpen = !modal.hidden;
          document.querySelector('#modal-close')?.click();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.63 timeline filters: search box, tag chips, scope quick / inbox",
            v63.get("controls") and v63.get("base", 0) >= 2 and v63.get("searchOk") and v63.get("emptyState")
            and v63.get("hasTag") and v63.get("tagOn") and v63.get("tagOk")
            and v63.get("quickItems", 0) >= 1 and v63.get("quickAllFromBox")
            and v63.get("inboxItems", 0) >= 1 and v63.get("hintOk") and v63.get("afterAll") and v63.get("modalOpen"), v63))

        # 27. v1.3.64: fast stripHtml (no DOM parse on huge html) + readEditorHtml strips blob src + mirror compact JSON
        v64a = json.loads(c.ev("""(async function(){
          const u = await import('./js/util.js');
          const B = await import('./js/blocks.js');
          const M = await import('./js/mirror.js');
          const store = await import('./js/store.js');
          const o = {};
          // stripHtml semantics + entities
          o.sem = u.stripHtml('<div>a&amp;b</div><div>c<br>d</div><img src="data:image/png;base64,AAAA">');
          o.semOk = o.sem === 'a&b\\nc\\nd';
          o.numEnt = u.stripHtml('<p>x&#x4e2d;&#25991; &lt;ok&gt;</p>') === 'x中文 <ok>';
          // huge html: must not create DOM nodes (old impl assigned innerHTML)
          const huge = '<span>' + '文字abc'.repeat(50000) + '</span><img data-asset="x.png" alt="">';
          const origCreate = document.createElement;
          let created = 0;
          document.createElement = function(){ created++; return origCreate.apply(this, arguments); };
          const t0 = performance.now();
          const txt = u.stripHtml(huge);
          const ms = Math.round((performance.now() - t0) * 10) / 10;
          document.createElement = origCreate;
          o.hugeLen = huge.length; o.txtLen = txt.length; o.created = created; o.ms = ms;
          o.fastOk = created === 0 && txt.length === 250000 && ms < 80;
          // readEditorHtml: blob src stripped for data-asset imgs
          const ed = document.createElement('div');
          ed.innerHTML = '<b>hi</b><img data-asset="abc.png" alt="" src="blob:http://x/123"><span style="color: rgb(255, 0, 0)">red</span>';
          const stored = B.readEditorHtml(ed);
          o.readOk = stored.includes('data-asset="abc.png"') && !stored.includes('blob:') && stored.includes('<b>hi</b>') && stored.includes('rgb(255, 0, 0)');
          // mirror: heavy page -> compact .ink.json (no pretty newlines); light page -> pretty
          const pgHeavy = { id: 'p_h', title: 'Heavy', updated: 1, blocks: [{ id: 'b1', type: 'text', html: '<div>' + 'x'.repeat(90000) + '</div>' }] };
          const pgLight = { id: 'p_l', title: 'Light', updated: 1, blocks: [{ id: 'b2', type: 'text', html: '<div>hi</div>' }] };
          const db = { notebooks: [{ id: 'n1', name: 'NB', sections: [{ id: 's1', name: 'Sec', pages: ['p_h', 'p_l'], children: [] }] }], pages: { p_h: pgHeavy, p_l: pgLight } };
          const files = M.buildMirrorFiles(db);
          const hj = files.find(f => f.path.endsWith('Heavy.ink.json'));
          const lj = files.find(f => f.path.endsWith('Light.ink.json'));
          o.mirrorFiles = files.length;
          o.heavyCompact = !!hj && !hj.content.includes('\\n') && hj.content.includes('data-asset') === false;
          o.lightPretty = !!lj && lj.content.includes('\\n');
          // mirror build time on real user-like db should be fast
          const t1 = performance.now(); M.buildMirrorFiles(store.S.db); o.mirrorMs = Math.round((performance.now() - t1) * 10) / 10;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.64 fast stripHtml (no DOM/entities) + readEditorHtml + compact heavy mirror JSON",
            v64a.get("semOk") and v64a.get("numEnt") and v64a.get("fastOk")
            and v64a.get("readOk") and v64a.get("heavyCompact") and v64a.get("lightPretty")
            and v64a.get("mirrorMs", 999) < 120, v64a))

        # 28. v1.3.64 RGB color picker: expanded palette + sliders/number/hex -> apply to selection
        v64b = json.loads(c.ev("""(async function(){
          const store = await import('./js/store.js');
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,100));
          const o = {};
          // prepare a text block with content
          const B = await import('./js/blocks.js');
          let ed = document.querySelector('.b-text[contenteditable]');
          ed.focus();
          ed.innerHTML = 'RGB调色测试文字';
          ed.dispatchEvent(new Event('input', {bubbles:true}));
          const rg = document.createRange(); rg.selectNodeContents(ed);
          const sl = getSelection(); sl.removeAllRanges(); sl.addRange(rg);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,260));
          const ink = document.querySelector('#fmt-row [data-c="inkPalette"]');
          o.rowVisible = !!ink && !ink.disabled;
          ink.click();
          await new Promise(r=>setTimeout(r,120));
          const pop = document.querySelector('.fmt-colorpop');
          o.hasPop = !!pop;
          o.swatches = pop ? pop.querySelectorAll('.fmt-swatch').length : 0;
          o.ranges = pop ? pop.querySelectorAll('.fmt-rgb-range').length : 0;
          o.nums = pop ? pop.querySelectorAll('.fmt-rgb-num').length : 0;
          const hexI = pop && pop.querySelector('.fmt-rgb-hex');
          o.hexStart = hexI && hexI.value;
          const set = (sel, v) => { const el = pop.querySelector(sel); el.value = String(v); el.dispatchEvent(new Event('input', {bubbles:true})); };
          set('.fmt-rgb-range[data-ch="r"]', 18);
          set('.fmt-rgb-num[data-num="g"]', 52);
          set('.fmt-rgb-range[data-ch="b"]', 86);
          o.hexAfter = hexI.value;
          o.chipBg = pop.querySelector('.fmt-rgb-chip').style.background;
          // hex input drives sliders
          hexI.value = '#abcdef'; hexI.dispatchEvent(new Event('input', {bubbles:true}));
          o.slidersAfterHex = [...pop.querySelectorAll('.fmt-rgb-range')].map(x=>x.value).join(',');
          hexI.value = '#123456'; hexI.dispatchEvent(new Event('input', {bubbles:true}));
          pop.querySelector('.fmt-rgb-apply').click();
          await new Promise(r=>setTimeout(r,160));
          o.popClosed = !document.querySelector('.fmt-colorpop');
          const styled = ed.querySelector('span');
          o.remembered = localStorage.getItem("inknote.lastInk") === "#123456";
          o.spanStyle = styled ? (styled.getAttribute('style') || '') : '';
          o.selText = String(getSelection());
          o.applied = /rgb\\s*\\(\\s*18,\\s*52,\\s*86\\s*\\)|#123456/i.test(o.spanStyle);
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.64 RGB color picker: 40 swatches, RGB sliders/number/hex, apply #123456 to selection",
            v64b.get("remembered") and v64b.get("rowVisible") and v64b.get("hasPop") and v64b.get("swatches", 0) >= 40
            and v64b.get("ranges") == 3 and v64b.get("nums") == 3
            and v64b.get("hexAfter") == "#123456" and str(v64b.get("chipBg", "")).replace(" ", "").lower() in ("rgb(18,52,86)", "#123456")
            and v64b.get("slidersAfterHex") == "171,205,239"
            and v64b.get("popClosed") and v64b.get("applied") and v64b.get("selText") == "RGB调色测试文字", v64b))

        # 29. v1.3.65 block resize: e/w only width, n/s only height (text included), corners both, no jump/clamp, reset height, near-edge click selects
        v65 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          B.setLayout('canvas');
          const page = store.currentPage();
          const blk = B.addBlock('text', { x: 120, y: 120 }, { html: '缩放测试文字一<br>缩放测试文字二', focus: false });
          await new Promise(r=>setTimeout(r,80));
          B.selectBlock(blk.id);
          await new Promise(r=>setTimeout(r,60));
          const el = document.querySelector('.block[data-id="' + blk.id + '"]');
          const o = {id: blk.id};
          o.activeHandlesShown = getComputedStyle(el.querySelector('.block-edge[data-dir="s"]')).display === 'block';
          o.zActive = getComputedStyle(el).zIndex;
          const drag = async (dir, dx, dy) => {
            const h = el.querySelector((dir.length === 2 ? '.block-corner' : '.block-edge') + '[data-dir="' + dir + '"]');
            const r = el.getBoundingClientRect();
            const hx = r.left + r.width / 2 + (dir.includes('e') ? r.width / 2 - 3 : dir.includes('w') ? -r.width / 2 + 3 : 0);
            const hy = r.top + r.height / 2 + (dir.includes('s') ? r.height / 2 - 3 : dir.includes('n') ? -r.height / 2 + 3 : 0);
            h.dispatchEvent(new PointerEvent('pointerdown', {bubbles:true, button:0, pointerType:'mouse', pointerId:88, clientX:hx, clientY:hy}));
            document.dispatchEvent(new PointerEvent('pointermove', {bubbles:true, pointerId:88, clientX:hx+dx, clientY:hy+dy}));
            document.dispatchEvent(new PointerEvent('pointerup', {bubbles:true, pointerId:88, clientX:hx+dx, clientY:hy+dy}));
            await new Promise(r=>setTimeout(r,40));
            return {x:blk.x, y:blk.y, w:blk.w, h:blk.h, sw:Math.round(el.getBoundingClientRect().width), sh:Math.round(el.getBoundingClientRect().height), sized: el.classList.contains('sized-h'), obj: el.classList.contains('is-object')};
          };
          const r0 = {x:blk.x, y:blk.y, w:el.offsetWidth, h:el.offsetHeight};
          o.r0 = r0;
          // s edge: only height +40, x/y/width unchanged
          let a = await drag('s', 0, 40);
          o.s = {dx:a.x-r0.x, dy:a.y-r0.y, dw:a.w-r0.w, dh:a.h-r0.h, sw:a.sw-r0.w, sh:a.sh-r0.h, sized:a.sized, obj:a.obj};
          // n edge: y +20, height -20, width/x unchanged
          const r1 = {x:blk.x, y:blk.y, w:a.w, h:a.h};
          let b = await drag('n', 0, 20);
          o.n = {dx:b.x-r1.x, dy:b.y-r1.y, dw:b.w-r1.w, dh:b.h-r1.h};
          // e edge: width +50 only
          const r2 = {x:blk.x, y:blk.y, w:b.w, h:b.h};
          let e = await drag('e', 50, 0);
          o.e = {dx:e.x-r2.x, dy:e.y-r2.y, dw:e.w-r2.w, dh:e.h-r2.h};
          // w edge: x +30, width -30 only
          const r3 = {x:blk.x, y:blk.y, w:e.w, h:e.h};
          let w = await drag('w', 30, 0);
          o.w = {dx:w.x-r3.x, dy:w.y-r3.y, dw:w.w-r3.w, dh:w.h-r3.h};
          // se corner: width +20 height +15, x/y unchanged
          const r4 = {x:blk.x, y:blk.y, w:w.w, h:w.h};
          let se = await drag('se', 20, 15);
          o.se = {dx:se.x-r4.x, dy:se.y-r4.y, dw:se.w-r4.w, dh:se.h-r4.h};
          // persisted after re-render
          B.renderCanvas();
          await new Promise(r=>setTimeout(r,80));
          const el2 = document.querySelector('.block[data-id="' + blk.id + '"]');
          o.persist = {h: Math.round(el2.getBoundingClientRect().height) === se.h, sized: el2.classList.contains('sized-h'), inlineH: el2.style.height};
          // double-click s edge resets auto height for text block
          const hs = el2.querySelector('.block-edge[data-dir="s"]');
          hs.dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          const el3 = document.querySelector('.block[data-id="' + blk.id + '"]');
          o.reset = {noH: blk.h === undefined, noSized: !el3.classList.contains('sized-h'), natural: Math.round(el3.getBoundingClientRect().height) < se.h};
          // click near block edge (blank sheet) selects block instead of creating new text block
          await new Promise(r=>setTimeout(r,800));
          const beforeN = page.blocks.length;
          const box = document.querySelector('#blocks').getBoundingClientRect();
          const z = S.zoom || 1;
          const sheet = document.querySelector('#sheet');
          const cx = box.left + Math.max(0, (blk.x || 0) - 8) * z;
          const cy = box.top + ((blk.y || 0) + 10) * z;
          sheet.dispatchEvent(new MouseEvent('click', {bubbles:true, clientX:cx, clientY:cy}));
          await new Promise(r=>setTimeout(r,60));
          o.near = {sameCount: page.blocks.length === beforeN, sel: S.selBlock === blk.id};
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.65 block resize all edges + corners, text auto height reset, near-edge click selects",
            v65.get("activeHandlesShown") and v65.get("zActive") in ("auto", "")
            and v65.get("s", {}).get("dx") == 0 and v65.get("s", {}).get("dy") == 0 and v65.get("s", {}).get("dw") == 0
            and v65.get("s", {}).get("dh") == 40 and v65.get("s", {}).get("sh") == 40 and v65.get("s", {}).get("sized") and not v65.get("s", {}).get("obj")
            and v65.get("n", {}).get("dx") == 0 and v65.get("n", {}).get("dy") == 20 and v65.get("n", {}).get("dw") == 0 and v65.get("n", {}).get("dh") == -20
            and v65.get("e", {}).get("dx") == 0 and v65.get("e", {}).get("dy") == 0 and v65.get("e", {}).get("dw") == 50 and v65.get("e", {}).get("dh") == 0
            and v65.get("w", {}).get("dx") == 30 and v65.get("w", {}).get("dy") == 0 and v65.get("w", {}).get("dw") == -30 and v65.get("w", {}).get("dh") == 0
            and v65.get("se", {}).get("dx") == 0 and v65.get("se", {}).get("dy") == 0 and v65.get("se", {}).get("dw") == 20 and v65.get("se", {}).get("dh") == 15
            and v65.get("persist", {}).get("h") and v65.get("persist", {}).get("sized")
            and v65.get("reset", {}).get("noH") and v65.get("reset", {}).get("noSized") and v65.get("reset", {}).get("natural")
            and v65.get("near", {}).get("sameCount") and v65.get("near", {}).get("sel"), v65))

        # 30. v1.3.66 global Ctrl+Z: typing grouped undo + focus restore, format undo while editing, delete undo, grid cell undo
        v66 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const store = await import('./js/store.js');
          const S = store.S;
          const u = await import('./js/util.js');
          u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,80));
          B.setLayout('canvas');
          const page = store.currentPage();
          const press = (key, shift) => document.dispatchEvent(new KeyboardEvent('keydown', {key, ctrlKey:true, shiftKey:!!shift, bubbles:true, cancelable:true}));
          const blk = B.addBlock('text', {x: 40, y: 40}, {html: '撤销原文', focus: false});
          await new Promise(r=>setTimeout(r,100));
          const o = {};
          const curBlk = () => store.currentPage().blocks.find(x=>x.id===blk.id);
          let host = document.querySelector('.block[data-id="' + blk.id + '"]');
          let ed = host.querySelector('.b-text');
          ed.focus();
          S.undo.length = 0; S.redo.length = 0;
          const typeBurst = (txt) => {
            ed.dispatchEvent(new InputEvent('beforeinput', {bubbles:true, inputType:'insertText', data: txt}));
            ed.innerHTML = (ed.innerHTML || '') + txt;
            ed.dispatchEvent(new Event('input', {bubbles:true}));
          };
          typeBurst('AAA');
          const stackAfter1 = S.undo.length;
          typeBurst('BBB');
          o.group = {after1: stackAfter1, after2: S.undo.length, html: curBlk().html};
          press('z');
          await new Promise(r=>setTimeout(r,140));
          host = document.querySelector('.block[data-id="' + blk.id + '"]');
          ed = host.querySelector('.b-text');
          o.undo1 = {html: curBlk().html, stack: S.undo.length, redo: S.redo.length, focusBack: document.activeElement === ed};
          press('y');
          await new Promise(r=>setTimeout(r,140));
          o.redo1 = {html: curBlk().html, stack: S.undo.length, redo: S.redo.length};
          host = document.querySelector('.block[data-id="' + blk.id + '"]');
          ed = host.querySelector('.b-text');
          ed.focus();
          const rg = document.createRange(); rg.selectNodeContents(ed);
          const sl = getSelection(); sl.removeAllRanges(); sl.addRange(rg);
          document.dispatchEvent(new Event('selectionchange'));
          await new Promise(r=>setTimeout(r,240));
          const beforeFmt = S.undo.length;
          const bold = document.querySelector('#fmt-row .fmt-btn[data-c="bold"]');
          o.boldBtn = !!bold && !bold.disabled;
          bold && bold.click();
          await new Promise(r=>setTimeout(r,120));
          o.fmt = {boldStyled: /font-weight: *(bold|700)/.test(curBlk().html || ''), pushed: S.undo.length - beforeFmt};
          press('z');
          await new Promise(r=>setTimeout(r,140));
          o.fmtUndo = {reverted: !/font-weight: *(bold|700)/.test(curBlk().html || ''), hasText: /AAABBB/.test(curBlk().html || ''), focusInBlock: !!document.activeElement?.closest?.('#blocks'), stack: S.undo.length};
          const countBefore = store.currentPage().blocks.length;
          B.selectBlock(blk.id);
          B.deleteBlock(blk.id);
          await new Promise(r=>setTimeout(r,90));
          const countDeleted = store.currentPage().blocks.length;
          document.activeElement?.blur?.();
          press('z');
          await new Promise(r=>setTimeout(r,140));
          o.delUndo = {before: countBefore, deleted: countDeleted, after: store.currentPage().blocks.length, restored: !!curBlk()};
          const gp = store.currentPage();
          const gb = {id: 'b_undo_grid', type: 'grid', x: 0, y: 400, rows: [['甲项','1'],['乙项','2']], cols: 2, headerRow: false, widths: [], heights: []};
          gp.blocks.push(gb);
          B.renderCanvas();
          await new Promise(r=>setTimeout(r,160));
          const td = document.querySelector('.block[data-id="b_undo_grid"] td[data-r="0"][data-c="0"]');
          o.gridTd = !!td;
          if (td) {
            td.focus();
            td.dispatchEvent(new InputEvent('beforeinput', {bubbles:true, inputType:'insertText', data:'改'}));
            td.textContent = '改后单元格';
            td.dispatchEvent(new Event('input', {bubbles:true}));
            await new Promise(r=>setTimeout(r,80));
            const mid = store.currentPage().blocks.find(x=>x.id==='b_undo_grid').rows[0][0];
            press('z');
            await new Promise(r=>setTimeout(r,180));
            o.grid = {edited: mid, restored: store.currentPage().blocks.find(x=>x.id==='b_undo_grid')?.rows[0][0], domCell: document.querySelector('.block[data-id="b_undo_grid"] td[data-r="0"][data-c="0"]')?.textContent};
          }
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.66 global Ctrl+Z: grouped typing undo, format undo while editing, delete undo, grid cell undo",
            v66.get("group", {}).get("after1") == 1 and v66.get("group", {}).get("after2") == 1
            and "AAABBB" in v66.get("group", {}).get("html", "")
            and "AAA" not in v66.get("undo1", {}).get("html", "") and "BBB" not in v66.get("undo1", {}).get("html", "")
            and v66.get("undo1", {}).get("focusBack") and v66.get("undo1", {}).get("redo") == 1
            and "AAABBB" in v66.get("redo1", {}).get("html", "")
            and v66.get("boldBtn") and v66.get("fmt", {}).get("boldStyled") and v66.get("fmt", {}).get("pushed", 0) >= 1
            and v66.get("fmtUndo", {}).get("reverted") and v66.get("fmtUndo", {}).get("hasText") and v66.get("fmtUndo", {}).get("focusInBlock")
            and v66.get("delUndo", {}).get("deleted") == v66.get("delUndo", {}).get("before", 0) - 1
            and v66.get("delUndo", {}).get("after") == v66.get("delUndo", {}).get("before") and v66.get("delUndo", {}).get("restored")
            and v66.get("gridTd") and v66.get("grid", {}).get("edited") == "改后单元格"
            and v66.get("grid", {}).get("restored") == "甲项" and v66.get("grid", {}).get("domCell") == "甲项", v66))

        # 31. v1.3.67 sync status UX: topbar chip + top banner (not bottom toast) + readable error toast
        v67 = json.loads(c.ev("""(async function(){
          const sync = await import('./js/sync.js');
          const u = await import('./js/util.js'); u.closeModal();
          document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
          await new Promise(r=>setTimeout(r,60));
          const o = {};
          const chip = document.querySelector('#btn-sync-state');
          const label = chip && chip.querySelector('.tb-sync-label');
          const banner = document.querySelector('#sync-banner');
          const title = document.querySelector('#sync-banner-title');
          const detail = document.querySelector('#sync-banner-detail');
          const act = document.querySelector('#sync-banner-action');
          const close = document.querySelector('#sync-banner-close');
          const dot = document.querySelector('#m-sync-dot');
          o.dom = !!(chip && label && banner && title && detail && act && close && dot);
          o.bannerInsideEditor = !!(banner && banner.closest('#editor') && banner.compareDocumentPosition(document.querySelector('#canvas-scroll')) & Node.DOCUMENT_POSITION_FOLLOWING);
          // warn -> chip + banner with action
          sync.syncUi('warn', '已暂停自动同步', '同步状态反复变化，已暂停自动拉取 60 秒；可点立即下载手动同步。', 'pull', true);
          o.warn = {state: chip.dataset.state, label: label.textContent, banner: !banner.hidden, kind: banner.dataset.kind,
                    title: title.textContent, detail: detail.textContent, act: act.textContent, actHidden: act.hidden};
          // close dismisses until next state change
          close.click();
          o.closed = banner.hidden;
          // ok -> hidden banner, chip sync ok, dot hidden
          sync.syncUi('ok', '已同步', '已上传本次修改');
          o.ok = {state: chip.dataset.state, label: label.textContent, banner: banner.hidden, dotHidden: dot.hidden};
          // warn again after ok -> banner reappears
          sync.syncUi('warn', '需要先下载云端内容', '本地数据明显少于云端。', 'pull', true);
          o.again = !banner.hidden && title.textContent === '需要先下载云端内容';
          // error -> error banner with open-sync action
          sync.syncUi('error', '上传失败', '网络异常', 'open', true);
          o.err = {kind: banner.dataset.kind, banner: !banner.hidden, act: act.textContent};
          // stale -> chip only, dot visible on mobile icon
          sync.syncUi('stale', '暂时连不上云端', '稍后自动重试');
          o.stale = {state: chip.dataset.state, bannerHidden: banner.hidden, dotHidden: dot.hidden, dotKind: dot.dataset.kind};
          sync.syncUi('off', '未开启同步', '点击配置云同步');
          o.off = {state: chip.dataset.state, bannerHidden: banner.hidden, dotHidden: dot.hidden};
          // error toast contrast (both themes)
          const lum = (rgb) => { const m = (rgb||'').match(/[0-9.]+/g) || [0,0,0]; const a = m.slice(0,3).map(v => { v = Number(v)/255; return v <= 0.03928 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); }); return 0.2126*a[0]+0.7152*a[1]+0.0722*a[2]; };
          const contrast = (bg, fg) => { const a = lum(bg), b = lum(fg); return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05); };
          const box = document.querySelector('#toasts');
          const t = document.createElement('div'); t.className = 'toast err'; t.textContent = '错误对比度测试'; box.appendChild(t);
          const prevTheme = document.documentElement.dataset.theme;
          document.documentElement.dataset.theme = 'light';
          const lcs = getComputedStyle(t);
          o.lightContrast = Math.round(contrast(lcs.backgroundColor, lcs.color) * 100) / 100;
          document.documentElement.dataset.theme = 'dark';
          const dcs = getComputedStyle(t);
          o.darkContrast = Math.round(contrast(dcs.backgroundColor, dcs.color) * 100) / 100;
          document.documentElement.dataset.theme = prevTheme || 'light';
          t.remove();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.67 sync status in topbar chip & top banner (not bottom toast) + high-contrast error toast",
            v67.get("dom") and v67.get("bannerInsideEditor")
            and v67.get("warn", {}).get("state") == "warn" and v67.get("warn", {}).get("label") == "已暂停自动同步"
            and v67.get("warn", {}).get("banner") and v67.get("warn", {}).get("kind") == "warn"
            and v67.get("warn", {}).get("act") == "立即下载" and not v67.get("warn", {}).get("actHidden")
            and v67.get("closed")
            and v67.get("ok", {}).get("state") == "ok" and v67.get("ok", {}).get("label") == "已同步" and v67.get("ok", {}).get("banner") and v67.get("ok", {}).get("dotHidden")
            and v67.get("again")
            and v67.get("err", {}).get("kind") == "error" and v67.get("err", {}).get("banner") and v67.get("err", {}).get("act") == "打开云同步"
            and v67.get("stale", {}).get("state") == "stale" and v67.get("stale", {}).get("bannerHidden") and not v67.get("stale", {}).get("dotHidden") and v67.get("stale", {}).get("dotKind") == "stale"
            and v67.get("off", {}).get("state") == "off" and v67.get("off", {}).get("bannerHidden") and v67.get("off", {}).get("dotHidden")
            and v67.get("lightContrast", 0) >= 7 and v67.get("darkContrast", 0) >= 7, v67))

        # 32. v1.3.68 sync size guard: hashed manifest must NOT treat compact migrated DB as behind
        v68 = json.loads(c.ev("""(async function(){
          const sync = await import('./js/sync.js');
          const o = {};
          o.legacyBlocks = sync.legacySizeBehind(679000, 4608390, "");
          o.hashedAllows = sync.legacySizeBehind(679000, 4608390, "8dc96e4e6510");
          o.smallOk = sync.legacySizeBehind(1000000, 1200000, "");
          o.zeroLocal = sync.legacySizeBehind(0, 4608390, "");
          o.pagesDropped = sync.pagesDropped(3, 30);
          o.pagesOk = sync.pagesDropped(30, 30);
          o.pagesNoBase = sync.pagesDropped(30, undefined);
          o.countPages = sync.countPages({pages:{a:{},b:{},c:{}}});
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.68 sync size guard: only legacy hashless manifests use byte-size check; page-drop guard works",
            v68.get("legacyBlocks") is True and v68.get("hashedAllows") is False and v68.get("smallOk") is False
            and v68.get("zeroLocal") is False and v68.get("pagesDropped") is True and v68.get("pagesOk") is False
            and v68.get("pagesNoBase") is False and v68.get("countPages") == 3, v68))

        # 37. v1.3.69 date normalization + 录音·AI 纪要（fake mic recording -> saved page with audio） + 图片下方自动文字块
        v69 = json.loads(c.ev("""(async function(){
          const U = await import('./js/util.js');
          const M = await import('./js/meeting.js');
          const o = {};
          o.d1 = U.normDateText('3/24/25');
          o.d2 = U.normDateText('10/28/2025');
          o.d3 = U.normDateText('11/5/2026 9:30 AM');
          o.keep = U.normDateText('3/4') + '|' + U.normDateText('2025-03-24') + '|' + U.normDateText('1/2/3/4') + '|' + U.normDateText('=SUM(A1:A2)');
          o.html = M.summaryToHtml('**摘要**\\n- 第一点\\n<script>x</script>');
          o.safe = !/<script/i.test(o.html) && o.html.includes('<b>摘要</b>') && o.html.includes('- 第一点');
          const ps = M.parseSummary('标题：周会纪要\\n\\n【摘要】讨论了排期');
          o.parsed = ps.title + '|' + ps.body;
          const store = await import('./js/store.js');
          const before = Object.keys(store.S.db.pages).length;
          document.querySelector('#m-record').click();
          o.modalOpen = !document.querySelector('#modal-overlay').hidden;
          o.modalTitle = document.querySelector('#modal-title').textContent;
          o.idle = !document.querySelector('[data-rec-sec="idle"]').hidden;
          o.startBtn = !!document.querySelector('#rec-start');
          document.querySelector('#rec-start').click();
          for (let i = 0; i < 60; i++) { if (!document.querySelector('[data-rec-sec="live"]').hidden) break; await new Promise(r => setTimeout(r, 150)); }
          await new Promise(r => setTimeout(r, 1300));
          o.toasts = document.querySelector('#toasts').textContent.slice(0, 80);
          o.live = !document.querySelector('[data-rec-sec="live"]').hidden;
          o.timer = document.querySelector('#rec-timer').textContent;
          o.bars = document.querySelectorAll('#rec-wave i').length;
          document.querySelector('#rec-pause').click();
          await new Promise(r => setTimeout(r, 350));
          o.pauseLabel = document.querySelector('#rec-live-label').textContent;
          o.pauseBtn = document.querySelector('#rec-pause').textContent;
          document.querySelector('#rec-pause').click();
          await new Promise(r => setTimeout(r, 300));
          o.resumeBtn = document.querySelector('#rec-pause').textContent;
          document.querySelector('#rec-stop').click();
          for (let i = 0; i < 100; i++) { if (!document.querySelector('[data-rec-sec="done"]').hidden) break; await new Promise(r => setTimeout(r, 150)); }
          o.done = !document.querySelector('[data-rec-sec="done"]').hidden;
          o.audioInfo = document.querySelector('#rec-audio-info').textContent;
          o.saveNewShown = !document.querySelector('#rec-save-new').hidden;
          o.errText = document.querySelector('#rec-err').textContent.slice(0, 30);
          document.querySelector('#rec-save-new').click();
          await new Promise(r => setTimeout(r, 600));
          const after = Object.keys(store.S.db.pages).length;
          o.pagesDelta = after - before;
          const pg = store.currentPage();
          o.pageTitle = pg && pg.title;
          o.pageTypes = (pg && pg.blocks || []).map(b => b.type);
          o.audioBlock = ((pg && pg.blocks || []).find(b => b.type === 'file') || {}).name || '';
          o.closed = document.querySelector('#modal-overlay').hidden;
          const B = await import('./js/blocks.js');
          const img = B.addBlock('image', {}, { dataUrl: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', caption: '', w: 180 });
          const tb = B.addTextBelow(img.id, { placeholder: '在下方写点说明…' });
          o.belowText = !!tb && tb.type === 'text';
          o.belowY = !!tb && (tb.y > (img.y || 0));
          o.belowPh = (document.querySelector('.block[data-id="' + tb.id + '"] .b-text') || {}).getAttribute && document.querySelector('.block[data-id="' + tb.id + '"] .b-text').getAttribute('data-ph');
          o.belowFocus = !!document.activeElement && document.activeElement.closest('.block') && document.activeElement.closest('.block').dataset.id === tb.id;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.69 date normalize + record modal (fake mic -> AI-free save new page with audio block) + caption text block below image",
            v69.get("d1") == "2025-03-24" and v69.get("d2") == "2025-10-28" and v69.get("d3") == "2026-11-05 9:30 AM"
            and v69.get("keep") == "3/4|2025-03-24|1/2/3/4|=SUM(A1:A2)" and v69.get("safe") is True
            and v69.get("parsed") == "周会纪要|【摘要】讨论了排期"
            and v69.get("modalOpen") is True and v69.get("idle") is True and v69.get("startBtn") is True
            and v69.get("live") is True and v69.get("timer", "") >= "00:01" and v69.get("bars") == 9
            and v69.get("pauseLabel") == "已暂停" and v69.get("pauseBtn") == "继续" and v69.get("resumeBtn") == "暂停"
            and v69.get("done") is True and v69.get("saveNewShown") is True
            and v69.get("pagesDelta") == 1 and "file" in (v69.get("pageTypes") or []) and v69.get("closed") is True
            and v69.get("belowText") is True and v69.get("belowY") is True and v69.get("belowPh") == "在下方写点说明…"
            and v69.get("belowFocus") is True, v69))

        # 34. v1.3.70 mobile pages view has a single "+" (FAB only) + live transcript box in recording modal
        c.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True})
        v70 = json.loads(c.ev("""(async function(){
          const o = {};
          document.body.dataset.view = 'pages';
          await new Promise(r => setTimeout(r, 250));
          const vis = (sel) => { const el = document.querySelector(sel); if (!el) return false; const st = getComputedStyle(el); const r = el.getBoundingClientRect(); return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
          o.fabVis = vis('#fab');
          o.topPlusVis = vis('#btn-new-page');
          o.quickVis = vis('#quick-insert');
          document.body.dataset.view = 'editor';
          window.__openRecordModal();
          await new Promise(r => setTimeout(r, 250));
          document.querySelector('#rec-start').click();
          for (let i = 0; i < 60; i++) { if (!document.querySelector('[data-rec-sec="live"]').hidden) break; await new Promise(r => setTimeout(r, 150)); }
          await new Promise(r => setTimeout(r, 600));
          o.live = !document.querySelector('[data-rec-sec="live"]').hidden;
          o.hasLiveBox = !!document.querySelector('#rec-live-record, .rec-live-record');
          o.liveText = (document.querySelector('#rec-live-transcript') || {}).textContent || '';
          o.liveState = (document.querySelector('#rec-live-trans-state') || {}).textContent || '';
          o.homeLit = document.querySelector('#rec-live-record, .rec-live-record') ? getComputedStyle(document.querySelector('.rec-live-record')).display : 'none';
          document.querySelector('#rec-stop').click();
          for (let i = 0; i < 100; i++) { if (!document.querySelector('[data-rec-sec="done"]').hidden) break; await new Promise(r => setTimeout(r, 150)); }
          o.done = !document.querySelector('[data-rec-sec="done"]').hidden;
          document.querySelector('#rec-foot-close').click();
          await new Promise(r => setTimeout(r, 400));
          o.closed = document.querySelector('#modal-overlay').hidden;
          return JSON.stringify(o);
        })()""", True))
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        checks.append(("v1.3.70 mobile single + in pages view + live transcript box visible during recording",
            v70.get("fabVis") is True and v70.get("topPlusVis") is False and v70.get("quickVis") is False
            and v70.get("live") is True and v70.get("hasLiveBox") is True and v70.get("homeLit") == "flex"
            and bool(v70.get("liveText", "").strip()) and bool(v70.get("liveState", "").strip())
            and v70.get("done") is True and v70.get("closed") is True, v70))

        # 35. v1.3.71 nested tables in editable grid (OneNote-style, 3 levels) + exports
        v71 = json.loads(c.ev("""(async function(){
          const G = await import('./js/grid.js');
          const host = document.createElement('div'); host.style.cssText='position:fixed;left:10px;top:10px;width:640px;z-index:99999;background:#fff';
          document.body.appendChild(host);
          const b = {id:'gnest', type:'grid', rows:[['外A','外B'],['外C','外D']], cols:2, headerRow:false, widths:[], heights:[]};
          G.renderGridBlock(b, host);
          const root = host.querySelector('.grid-wrap > table.b-grid');
          const rootTd = root.querySelector('td[data-r="0"][data-c="0"]');
          rootTd.focus();
          await new Promise(r=>setTimeout(r,60));
          host.querySelector('[data-g="nest"]').click();
          await new Promise(r=>setTimeout(r,140));
          const o = {};
          o.subKind = !!(b.rows[0][0] && typeof b.rows[0][0]==='object' && b.rows[0][0].table);
          o.subText = b.rows[0][0] && b.rows[0][0].text;
          o.subRows = b.rows[0][0]?.table?.rows?.length;
          o.subCols = b.rows[0][0]?.table?.cols;
          const nested = host.querySelector('table.b-grid[data-path="0:0"]');
          o.nestedDom = !!nested;
          o.nestedDepth = nested && nested.dataset.depth;
          o.activeNested = !!(document.activeElement && document.activeElement.closest('table.b-grid') && document.activeElement.closest('table.b-grid').dataset.path === '0:0');
          const ntd = nested.querySelector('td[data-r="0"][data-c="0"]');
          ntd.focus(); ntd.textContent = '内1';
          ntd.dispatchEvent(new InputEvent('beforeinput', {bubbles:true, inputType:'insertText', data:'内1'}));
          ntd.dispatchEvent(new Event('input', {bubbles:true}));
          await new Promise(r=>setTimeout(r,60));
          o.nestedVal = b.rows[0][0]?.table?.rows?.[0]?.[0];
          host.querySelector('[data-g="add-row"]').click();
          await new Promise(r=>setTimeout(r,140));
          o.nestedRowsAfterAdd = b.rows[0][0].table.rows.length;
          o.rootRowsAfterNestedAdd = b.rows.length;
          const ntd2 = host.querySelector('table.b-grid[data-path="0:0"] td[data-r="0"][data-c="0"]');
          ntd2.focus();
          await new Promise(r=>setTimeout(r,60));
          host.querySelector('[data-g="nest"]').click();
          await new Promise(r=>setTimeout(r,140));
          o.deepCell = !!(b.rows[0][0]?.table?.rows?.[0]?.[0] && typeof b.rows[0][0].table.rows[0][0] === 'object' && b.rows[0][0].table.rows[0][0].table);
          o.deepPath = !!host.querySelector('table.b-grid[data-path="0:0/0:0"]');
          const deepTd = host.querySelector('table.b-grid[data-path="0:0/0:0"] td[data-r="0"][data-c="0"]');
          deepTd.focus();
          await new Promise(r=>setTimeout(r,60));
          host.querySelector('[data-g="nest"]').click();
          await new Promise(r=>setTimeout(r,120));
          o.depthLimited = !!b.rows[0][0].table.rows[0][0].table && !host.querySelector('table.b-grid[data-path="0:0/0:0/0:0"]');
          const gtext = host.querySelector('table.b-grid[data-path=""] td.g-td-sub > .g-text');
          gtext.focus();
          await new Promise(r=>setTimeout(r,60));
          host.querySelector('[data-g="unnest"]').click();
          await new Promise(r=>setTimeout(r,140));
          o.afterUnnest = b.rows[0][0];
          host.querySelector('[data-g="nest"]').click();
          await new Promise(r=>setTimeout(r,140));
          const E = await import('./js/exporters.js');
          o.reNest = !!(b.rows[0][0] && typeof b.rows[0][0] === 'object' && b.rows[0][0].table);
          b.rows[0][0].table.rows[0][0] = '孙表X';
          const page = {title:'嵌套导出', blocks:[b]};
          const md = E.pageToMarkdown(page);
          const html = E.pageToHtml(page);
          o.mdFlat = md.includes('〔子表：孙表X〕');
          o.htmlNested = /<(?:td|th)>[\\s\\S]*?<table>[\\s\\S]*?<\\/table>[\\s\\S]*?<\\/(?:td|th)>/.test(html) && html.includes('孙表X');
          host.remove();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.71 nested tables: insert child table in cell, edit/add-row in nested layer, 3-level limit, unnest keeps text, markdown flatten + HTML keep nesting",
            v71.get("subKind") is True and v71.get("subText") == "外A" and v71.get("subRows") == 2 and v71.get("subCols") == 2
            and v71.get("nestedDom") is True and v71.get("nestedDepth") == "1" and v71.get("activeNested") is True
            and v71.get("nestedVal") == "内1" and v71.get("nestedRowsAfterAdd") == 3 and v71.get("rootRowsAfterNestedAdd") == 2
            and v71.get("deepCell") is True and v71.get("deepPath") is True and v71.get("depthLimited") is True
            and v71.get("afterUnnest") == "外A" and v71.get("mdFlat") is True and v71.get("htmlNested") is True, v71))

        # 36. v1.3.72 imported read-only table -> editable online grid (formula evaluated, trailing blanks trimmed, oversize/empty skipped, undo/redo, nested table on converted grid)
        v72 = json.loads(c.ev("""(async function(){
          const T = await import('./js/table.js');
          const st = await import('./js/store.js');
          const p = st.currentPage();
          const o = {};
          const emptyRes = T.tableToGrids({ sheets:[{ name:'空表', rows:[['',''],['','']], cols:2 }] });
          o.emptySkipped = emptyRes.grids.length === 0 && emptyRes.skipped.length === 1 && emptyRes.skipped[0].reason === '空表';
          const t0 = { id:'b_tbl_test72', type:'table', x:20, y:10, w:700, mode:'embed', name:'导入.xlsx',
            sheets:[
              { name:'销售', rows:[['月份','金额','备注'],['1月','',''],['2月','',''],['','','']], cols:3 },
              { name:'太大', rows:Array.from({length:301},()=>['a']), cols:1 }
            ], active:0, formulas:{'1:1':'=1+2'}, headerRow:true, source:{path:'',ext:'xlsx'} };
          p.blocks.push(t0);
          const grids = T.convertTableToOnline(t0);
          o.count = (grids || []).length;
          o.gridId = grids && grids[0].id;
          const g = p.blocks.find(b => b.id === o.gridId);
          o.type = g && g.type;
          o.rows = g && JSON.stringify(g.rows);
          o.cols = g && g.cols;
          o.headerRow = g && g.headerRow;
          o.toast = document.querySelector('#toasts').textContent;
          o.dom = !!document.querySelector('.block[data-id="' + o.gridId + '"] table.b-grid');
          o.domTd = document.querySelectorAll('.block[data-id="' + o.gridId + '"] table.b-grid td[data-r]').length;
          st.undo();
          await new Promise(r => setTimeout(r, 300));
          const p2 = st.currentPage();
          o.undoTable = p2.blocks.some(b => b.id === 'b_tbl_test72' && b.type === 'table');
          o.undoGrid = p2.blocks.some(b => b.id === o.gridId);
          st.redo();
          await new Promise(r => setTimeout(r, 300));
          const p3 = st.currentPage();
          const g3 = p3.blocks.find(b => b.id === o.gridId);
          o.redoGrid = !!g3;
          const td = document.querySelector('.block[data-id="' + o.gridId + '"] td[data-r="0"][data-c="1"]');
          if (td) { td.focus(); await new Promise(r => setTimeout(r, 80)); document.querySelector('.block[data-id="' + o.gridId + '"] [data-g="nest"]').click(); await new Promise(r => setTimeout(r, 160)); }
          o.nested = !!(g3 && g3.rows[0][1] && typeof g3.rows[0][1] === 'object' && g3.rows[0][1].table);
          p3.blocks = p3.blocks.filter(b => b.id !== 'b_tbl_test72' && b.id !== o.gridId);
          const B = await import('./js/blocks.js');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.72 table block -> online table: formula evaluated, trailing blanks trimmed, empty/oversize sheets skipped, DOM renders, undo restores read-only table, redo + nested table works",
            v72.get("emptySkipped") is True
            and v72.get("count") == 1 and v72.get("type") == "grid"
            and v72.get("rows") == json.dumps([["月份","金额","备注"],["1月","3",""],["2月","",""]], ensure_ascii=False, separators=(",", ":"))
            and v72.get("cols") == 3 and v72.get("headerRow") is True
            and "太大" in (v72.get("toast") or "")
            and v72.get("dom") is True and v72.get("domTd") == 9
            and v72.get("undoTable") is True and v72.get("undoGrid") is False
            and v72.get("redoGrid") is True and v72.get("nested") is True, v72))

        # 37. v1.3.72 launch page setting: pick a specific page / section, saved to prefs, boot resolves it ahead of lastPage
        v72b = json.loads(c.ev("""(async function(){
          const Ui = await import('./js/ui.js');
          const st = await import('./js/store.js');
          const o = {};
          const prefs = st.S.db.prefs;
          const oldTarget = prefs.launchTarget ? JSON.parse(JSON.stringify(prefs.launchTarget)) : null;
          const oldLast = prefs.lastPage;
          const ids = Object.keys(st.S.db.pages);
          const targetId = ids.find(id => id !== st.S.pageId) || st.S.pageId;
          const targetTitle = st.S.db.pages[targetId].title;
          Ui.openLaunchModal();
          await new Promise(r => setTimeout(r, 120));
          const tsel = document.querySelector('#lg-target');
          o.hasSel = !!tsel && !!document.querySelector('#lg-page') && !!document.querySelector('#lg-sec2');
          o.pageRowHidden0 = document.querySelector('#lg-page-row').hidden;
          tsel.value = 'page';
          tsel.dispatchEvent(new Event('change'));
          await new Promise(r => setTimeout(r, 60));
          o.pageRowShown = !document.querySelector('#lg-page-row').hidden && document.querySelector('#lg-sec2-row').hidden;
          o.optCount = document.querySelectorAll('#lg-page option').length;
          o.hasTargetOpt = Array.from(document.querySelectorAll('#lg-page option')).some(x => x.value === targetId);
          document.querySelector('#lg-page').value = targetId;
          document.querySelector('[data-k="ok"]').click();
          await new Promise(r => setTimeout(r, 120));
          o.closed = document.querySelector('#modal-overlay').hidden;
          o.savedMode = prefs.launchTarget && prefs.launchTarget.mode;
          o.savedPage = prefs.launchTarget && prefs.launchTarget.pageId;
          o.bootWithTarget = st.resolveBootPage({ launchTarget: prefs.launchTarget, lastPage: st.S.pageId });
          o.bootLast = st.resolveBootPage({ launchTarget: { mode: 'last' }, lastPage: targetId });
          o.bootNoLast = st.resolveBootPage({ launchTarget: null, lastPage: 'missing' });
          const sec = st.S.db.notebooks[0].sections[0];
          o.bootSec = st.resolveBootPage({ launchTarget: { mode: 'section', sectionId: sec.id }, lastPage: 'missing' });
          o.secFirst = sec.pages[0];
          o.bootDeleted = st.resolveBootPage({ launchTarget: { mode: 'page', pageId: 'nope' }, lastPage: targetId });
          if (oldTarget) prefs.launchTarget = oldTarget; else delete prefs.launchTarget;
          prefs.lastPage = oldLast;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.72 launch page setting: page/section pickers toggle, saves launchTarget, boot page prefers launch target over lastPage, falls back on lastPage/first page/deleted target",
            v72b.get("hasSel") is True and v72b.get("pageRowHidden0") is True and v72b.get("pageRowShown") is True
            and v72b.get("optCount", 0) >= 2 and v72b.get("hasTargetOpt") is True and v72b.get("closed") is True
            and v72b.get("savedMode") == "page" and v72b.get("savedPage") == v72b.get("bootWithTarget")
            and v72b.get("bootLast") == v72b.get("savedPage")
            and v72b.get("bootSec") == v72b.get("secFirst")
            and v72b.get("bootDeleted") == v72b.get("savedPage")
            and bool(v72b.get("bootNoLast")), v72b))

        # 38. v1.3.73 Word preview tables -> nested online grids; OneNote rich_rows (nested tables) -> editable nested grid
        v73 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const G = await import('./js/grid.js');
          const st = await import('./js/store.js');
          const N = await import('./js/onenote.js');
          const o = {};
          const wrap = document.createElement('div');
          wrap.innerHTML = `<table class="doc-tbl"><tr><td>外层左</td><td><p>外层右-说明</p><table class="doc-tbl"><tr><td>内层A</td><td>内层B</td></tr><tr><td>内层C</td><td>内层D</td></tr></table></td></tr><tr><td>外2</td><td>外3</td></tr></table>`;
          const g0 = B.htmlTableToGrid(wrap.querySelector('table'), 0);
          o.pureRows = JSON.stringify(g0.rows);
          o.pureCols = g0.cols;
          o.pureHeader = g0.headerRow;
          const p = st.currentPage();
          const docBlock = { id:'b_doctbl73', type:'doc', x:30, y:40, w:700, h:300, name:'带表.docx',
            html: `<p>文档正文</p><table class="doc-tbl"><tr><td>列1</td><td><p>说明</p><table class="doc-tbl"><tr><td>子1</td><td>子2</td></tr></table></td></tr><tr><td>A</td><td>B</td></tr></table><p>尾</p>` };
          p.blocks.push(docBlock);
          B.renderCanvas();
          await new Promise(r => setTimeout(r, 80));
          o.docBtn = !!document.querySelector('.block[data-id="b_doctbl73"] [data-d="to-grid"]');
          const res = B.docTablesToGrids(docBlock);
          o.docGrids = res.grids.length;
          o.docSkipped = res.skipped.length;
          const gb = res.grids[0];
          o.docCols = gb && gb.cols;
          o.docNestedText = gb && gb.rows[0][1] && gb.rows[0][1].text;
          o.docNestedSub = gb && !!(gb.rows[0][1] && gb.rows[0][1].table && gb.rows[0][1].table.rows[0][0] === '子1');
          o.docKept = p.blocks.some(b => b.id === 'b_doctbl73');
          const idxDoc = p.blocks.findIndex(b => b.id === 'b_doctbl73');
          const idxGrid = p.blocks.findIndex(b => b.id === gb.id);
          o.docAdjacent = idxGrid === idxDoc + 1;
          o.docBelow = gb.y > (docBlock.y || 0);
          o.docDom = !!document.querySelector('.block[data-id="' + gb.id + '"] table.b-grid');
          o.docNestedDom = !!document.querySelector('.block[data-id="' + gb.id + '"] table.b-grid[data-path="0:1"]');
          st.undo();
          await new Promise(r => setTimeout(r, 250));
          const p2 = st.currentPage();
          o.docUndo = p2.blocks.some(b => b.id === 'b_doctbl73') && !p2.blocks.some(b => b.id === gb.id);

          const conv = N.onePageToInkBlocks({ blocks: [
            { kind:'table', rows:[['外A','外B'],['外C','外D']], rich_rows:{ rows:[['外A',{text:'子表说明', table:{rows:[['内1','内2'],['内3','内4']], cols:2}}],['外C','外D']], cols:2 } },
            { kind:'table', rows:[['旧表1','旧表2']], cols:2 },
            { kind:'paragraph', text:'普通段落' }
          ] }, 1234567);
          o.oneTypes = conv.blocks.map(b => b.type).join(',');
          const nb = conv.blocks[0];
          o.oneNested = !!(nb.rows && nb.rows[0] && nb.rows[0][1] && typeof nb.rows[0][1] === 'object' && nb.rows[0][1].table && nb.rows[0][1].table.rows[0][0] === '内1');
          o.oneText = nb.rows && nb.rows[0][1] && nb.rows[0][1].text;
          o.oneCols = nb.cols;
          o.oneHeader = nb.headerRow;
          const host = document.createElement('div');
          host.style.cssText = 'position:fixed;left:10px;top:10px;width:640px;z-index:99999;background:#fff';
          document.body.appendChild(host);
          G.renderGridBlock(nb, host);
          o.oneDom = !!host.querySelector('table.b-grid[data-path="0:1"]');
          o.oneDeep = !!(nb.rows[0][1].table.rows[0][0] && host.querySelector('table.b-grid[data-path="0:1"] td[data-r="0"][data-c="0"]'));
          host.remove();
          // 4 层输入：第 4 层摊成文字，不产生第 4 层 table 对象
          const T4 = { rows:[['L4']], cols:1 };
          const T3 = { rows:[[{ text:'L3', table:T4 }]], cols:1 };
          const T2 = { rows:[['L2',{ text:'', table:T3 }]], cols:2 };
          const deepIn = { kind:'table', rich_rows:{ rows:[['L1',{ text:'', table:T2 }]], cols:2 } };
          const dc = N.onePageToInkBlocks({ blocks:[deepIn] }, 7654321).blocks[0];
          const c3 = dc.rows[0][1].table.rows[0][1].table.rows[0][0];
          o.deepFlat = typeof c3 === 'string' && c3.indexOf('L3') >= 0 && c3.indexOf('L4') >= 0;
          // 清理测试块
          const p3 = st.currentPage();
          p3.blocks = p3.blocks.filter(b => b.id !== 'b_doctbl73' && b.id !== gb.id);
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.73 Word preview tables -> online grids (nested table preserved, toolbar button, inserted below doc, undo) + OneNote rich_rows nested table -> editable grid (3 levels, 4th flattened)",
            v73.get("pureCols") == 2 and v73.get("pureHeader") is False
            and json.loads(v73.get("pureRows")) == [["外层左", {"text": "外层右-说明", "table": {"rows": [["内层A","内层B"],["内层C","内层D"]], "cols": 2, "headerRow": False, "widths": [], "heights": [], "pad": "s"}}], ["外2","外3"]]
            and v73.get("docBtn") is True and v73.get("docGrids") == 1 and v73.get("docSkipped") == 0
            and v73.get("docCols") == 2 and v73.get("docNestedText") == "说明" and v73.get("docNestedSub") is True
            and v73.get("docKept") is True and v73.get("docAdjacent") is True and v73.get("docBelow") is True
            and v73.get("docDom") is True and v73.get("docNestedDom") is True and v73.get("docUndo") is True
            and v73.get("oneTypes") == "grid,table,text" and v73.get("oneNested") is True and v73.get("oneText") == "子表说明"
            and v73.get("oneCols") == 2 and v73.get("oneHeader") is False
            and v73.get("oneDom") is True and v73.get("oneDeep") is True and v73.get("deepFlat") is True, v73))

        # 39. v1.3.74 inline tags (render, toggle done, picker presets + custom) + cross-page tag summary (counts, filter, checkbox, jump)
        v74 = json.loads(c.ev("""(async function(){
          const B = await import('./js/blocks.js');
          const T = await import('./js/tags.js');
          const st = await import('./js/store.js');
          const o = {};
          const p = st.currentPage();
          const ids = ['b_tag1','b_tag2','b_tag3'];
          p.blocks = (p.blocks || []).filter(x => !ids.includes(x.id));
          p.blocks.push({ id:'b_tag1', type:'text', x:10, y:10, w:320, html:'<b>买牛奶</b>', tags:['待办','重要','客户A'] });
          p.blocks.push({ id:'b_tag2', type:'text', x:10, y:90, w:320, html:'普通段落' });
          p.blocks.push({ id:'b_tag3', type:'todo', x:10, y:150, w:320, items:[{text:'写周报', done:false}], tags:['想法'] });
          B.renderCanvas();
          await new Promise(r => setTimeout(r, 160));
          const el1 = document.querySelector('.block[data-id="b_tag1"]');
          const el2 = document.querySelector('.block[data-id="b_tag2"]');
          const el3 = document.querySelector('.block[data-id="b_tag3"]');
          o.chips1 = el1.querySelectorAll('.blk-tags .blk-tag').length;
          o.hasTodoChip = !!el1.querySelector('.blk-tag.t-todo');
          o.hasImpChip = !!el1.querySelector('.blk-tag.t-important');
          o.hasCustomChip = !!el1.querySelector('.blk-tag.t-custom');
          o.hasCheck = !!el1.querySelector('[data-tag-check]');
          o.noGhostTagged = !el1.querySelector('.blk-tag-ghost');
          o.ghostUntagged = !!el2.querySelector('.blk-tag-ghost') && !el2.querySelector('.blk-tags');
          o.todoTagged = !!el3.querySelector('.blk-tags .blk-tag.t-idea') && !!el3.querySelector('.blk-tag-add');
          el1.querySelector('[data-tag-check]').click();
          await new Promise(r => setTimeout(r, 120));
          const g1 = st.currentPage().blocks.find(x => x.id === 'b_tag1');
          o.done1 = g1.tagDone === true;
          o.doneClass = document.querySelector('.block[data-id="b_tag1"]').classList.contains('is-tagdone');
          o.doneChip = document.querySelector('.block[data-id="b_tag1"] .blk-tag.t-todo').classList.contains('is-done');
          T.openTagPicker('b_tag2');
          await new Promise(r => setTimeout(r, 140));
          o.pickOpen = !document.querySelector('#modal-overlay').hidden && document.querySelector('#modal-title').textContent === '标签';
          o.presets = document.querySelectorAll('[data-tag-preset]').length;
          document.querySelector('[data-tag-preset="问题"]').click();
          const inp = document.querySelector('#tag-pick-input');
          inp.value = '客户B';
          document.querySelector('#tag-pick-add').click();
          await new Promise(r => setTimeout(r, 60));
          o.curChips = document.querySelectorAll('#tag-pick-cur .blk-tag').length;
          document.querySelector('[data-tag-preset="问题"]').click();
          await new Promise(r => setTimeout(r, 40));
          o.curAfterToggleOff = document.querySelectorAll('#tag-pick-cur .blk-tag').length;
          document.querySelector('[data-tag-preset="问题"]').click();
          document.querySelector('#modal-overlay [data-k="ok"]').click();
          await new Promise(r => setTimeout(r, 220));
          const g2 = st.currentPage().blocks.find(x => x.id === 'b_tag2');
          o.tags2 = JSON.stringify(g2.tags);
          o.pickerClosed = document.querySelector('#modal-overlay').hidden;
          o.bar2 = !!document.querySelector('.block[data-id="b_tag2"] .blk-tags');
          T.openTagSummary();
          await new Promise(r => setTimeout(r, 160));
          o.sumTitle = document.querySelector('#modal-title').textContent;
          o.sumChips = document.querySelectorAll('.tag-sum-chip').length;
          o.sumRowsAll = document.querySelectorAll('.tag-row').length;
          o.stats = (document.querySelector('.tag-sum-stats') || {}).textContent || '';
          document.querySelector('[data-sum-filter="问题"]').click();
          await new Promise(r => setTimeout(r, 120));
          o.rowsQuestion = document.querySelectorAll('.tag-row').length;
          o.rowQuestionText = (document.querySelector('.tag-row .tag-row-text') || {}).textContent || '';
          o.stillOpen = !document.querySelector('#modal-overlay').hidden;
          document.querySelector('[data-sum-filter="all"]').click();
          await new Promise(r => setTimeout(r, 100));
          document.querySelector('.tag-row[data-block="b_tag1"] [data-sum-check]').click();
          await new Promise(r => setTimeout(r, 140));
          const g1b = st.currentPage().blocks.find(x => x.id === 'b_tag1');
          o.doneAfterSum = g1b.tagDone === false;
          o.stillOpen2 = !document.querySelector('#modal-overlay').hidden;
          document.querySelector('.tag-row[data-block="b_tag2"]').click();
          await new Promise(r => setTimeout(r, 220));
          o.jumpClosed = document.querySelector('#modal-overlay').hidden;
          const be2 = document.querySelector('.block[data-id="b_tag2"]');
          o.jumpFocus = !!be2 && be2.classList.contains('is-tag-focus');
          const p2 = st.currentPage();
          p2.blocks = p2.blocks.filter(x => !ids.includes(x.id));
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.74 inline tags: chips on paragraph/todo, ghost add button, checkbox toggles done + strikethrough, picker presets/custom, summary counts/filter/checkbox/jump",
            v74.get("chips1") == 3 and v74.get("hasTodoChip") is True and v74.get("hasImpChip") is True
            and v74.get("hasCustomChip") is True and v74.get("hasCheck") is True and v74.get("noGhostTagged") is True
            and v74.get("ghostUntagged") is True and v74.get("todoTagged") is True
            and v74.get("done1") is True and v74.get("doneClass") is True and v74.get("doneChip") is True
            and v74.get("pickOpen") is True and v74.get("presets") == 5 and v74.get("curChips") == 2
            and v74.get("curAfterToggleOff") == 1
            and sorted(json.loads(v74.get("tags2") or "[]")) == sorted(["问题", "客户B"])
            and v74.get("pickerClosed") is True and v74.get("bar2") is True
            and v74.get("sumTitle") == "标签汇总" and v74.get("sumChips", 0) >= 6 and v74.get("sumRowsAll") == 3
            and "3 条带标签内容" in (v74.get("stats") or "")
            and v74.get("rowsQuestion") == 1 and v74.get("rowQuestionText") == "普通段落" and v74.get("stillOpen") is True
            and v74.get("doneAfterSum") is True and v74.get("stillOpen2") is True
            and v74.get("jumpClosed") is True and v74.get("jumpFocus") is True, v74))

        # 40. v1.3.74 mobile UI fixes: single search / no redundant back arrow / notebook caret + no duplicate + / format popup closes on back without leaving page / blank tap adds blocks even after typing
        c.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True})
        v74m = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const ui = await import('./js/ui.js');
          const B = await import('./js/blocks.js');
          const o = {};
          const vis = (sel) => { const el = document.querySelector(sel); if (!el) return false; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          document.body.dataset.view = 'notebooks';
          ui.renderSidebar();
          await wait(260);
          o.searchHidden = !vis('#m-search');
          o.fabVis = vis('#fab');
          o.navSearchVis = vis('.mnav[data-mnav="search"]');
          o.backHiddenNb = !vis('#m-back');
          o.dupAddHidden = !vis('.nb-actions [data-addsec]');
          o.caretVis = vis('#notebook-list .nb:not(.collapsed) .nb-caret');
          o.secNewVis = vis('.sec-new');
          o.moreVis = vis('.nb-actions [data-nbmenu]');
          const nb = st.S.db.notebooks[0];
          nb.collapsed = true; ui.renderSidebar(); await wait(80);
          o.caretRotCollapsed = document.querySelector('.nb[data-nb="' + nb.id + '"]')?.classList.contains('collapsed') === true;
          document.querySelector('.nb[data-nb="' + nb.id + '"] .nb-head').click();
          await wait(260);
          o.expandedByHead = nb.collapsed === false;
          o.viewStayedNotebooks = document.body.dataset.view === 'notebooks';
          o.sectionsShown = document.querySelectorAll('.nb[data-nb="' + nb.id + '"] .sec').length > 0;
          document.querySelector('.nb[data-nb="' + nb.id + '"] .nb-head').click();
          await wait(200);
          o.collapsedByHead = nb.collapsed === true && document.body.dataset.view === 'notebooks';
          nb.collapsed = false; ui.renderSidebar(); await wait(380);
          const sec = document.querySelector('.nb[data-nb="' + nb.id + '"] .sec');
          if (sec) sec.click();
          await wait(320);
          o.secToPages = document.body.dataset.view === 'pages';
          o.backHiddenPages = !vis('#m-back');
          document.body.dataset.view = 'editor'; await wait(400);
          o.backHiddenEditor = !vis('#m-back');
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [];
          B.renderCanvas();
          await wait(150);
          const tapAt = (x, y) => {
            const el = document.elementFromPoint(x, y);
            if (!el) return false;
            for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
              el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, view: window }));
            }
            return true;
          };
          const tapBlank = () => {
            const mf = document.querySelector('#m-fmt');
            const mfVisible = mf && !mf.hidden && getComputedStyle(mf).display !== 'none';
            const mfTop = mfVisible ? mf.getBoundingClientRect().top : window.innerHeight - 130;
            const br = document.querySelector('#blocks').getBoundingClientRect();
            const sr = document.querySelector('#sheet').getBoundingClientRect();
            const y = Math.max(sr.top + 30, Math.min(mfTop - 46, Math.max(br.bottom + 70, sr.top + 160)));
            const x = Math.round((sr.left + sr.right) / 2);
            const el0 = document.elementFromPoint(x, y);
            const okTarget = !!(el0 && !el0.closest('.block') && !el0.closest('#m-fmt') && !el0.closest('#quick-bar'));
            tapAt(x, y);
            return { okTarget, target: el0 ? (el0.id || el0.className || el0.tagName) : '', y };
          };
          o.tap1 = tapBlank(); await wait(180);
          o.tapN1 = p.blocks.length;
          o.tap2 = tapBlank(); await wait(180);
          o.tapN2 = p.blocks.length;
          const focused = document.activeElement;
          if (focused && focused.classList && focused.classList.contains('b-text')) {
            focused.innerHTML = '输入文字';
            focused.dispatchEvent(new Event('input', { bubbles: true }));
            await wait(120);
          }
          o.tap3 = tapBlank(); await wait(240);
          o.tapAfterText = p.blocks.length;
          o.tap4 = tapBlank(); await wait(240);
          o.tapAfterText2 = p.blocks.length;
          o.lastFocused = !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.block') && document.activeElement.closest('.block') === document.querySelector('#blocks .block:last-child'));
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          // 格式弹层：返回键只关弹层、不离开编辑页；切视图时也会收起
          document.body.dataset.view = 'editor';
          const firstEd = document.querySelector('.block .b-text');
          firstEd?.focus();
          await wait(120);
          const openMore = () => { const b = document.querySelector('#m-fmt [data-c="__more"]'); if (!b) return false; b.click(); return !!document.querySelector('.fmt-more-pop'); };
          o.moreOpened = openMore();
          o.back1 = window.__inknoteBack();
          o.moreClosedByBack = !document.querySelector('.fmt-more-pop');
          o.stillEditor = document.body.dataset.view === 'editor';
          await wait(420);
          o.moreOpened2 = openMore();
          document.querySelector('#m-navbar .mnav[data-mnav="notes"]')?.click();
          await wait(320);
          o.moreClosedOnView = !document.querySelector('.fmt-more-pop');
          o.viewAfterNav = document.body.dataset.view;
          openMore();
          o.back2 = window.__inknoteBack();
          o.viewAfterBack2 = document.body.dataset.view;
          document.body.dataset.view = 'editor';
          return JSON.stringify(o);
        })()""", True))
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        checks.append(("v1.3.74 mobile fixes: top search hidden (bottom nav keeps search), back arrow hidden on all views, notebook caret toggles without leaving notebooks, duplicate add-section hidden, format popup back closes only popup then view, blank taps add blocks after typing",
            v74m.get("searchHidden") is True and v74m.get("navSearchVis") is True
            and v74m.get("backHiddenNb") is True and v74m.get("backHiddenPages") is True and v74m.get("backHiddenEditor") is True
            and v74m.get("dupAddHidden") is True and v74m.get("caretVis") is True and v74m.get("secNewVis") is True and v74m.get("moreVis") is True
            and v74m.get("expandedByHead") is True and v74m.get("viewStayedNotebooks") is True and v74m.get("sectionsShown") is True
            and v74m.get("collapsedByHead") is True and v74m.get("caretRotCollapsed") is True
            and v74m.get("secToPages") is True
            and (v74m.get("tap1") or {}).get("okTarget") is True and (v74m.get("tap2") or {}).get("okTarget") is True
            and (v74m.get("tap3") or {}).get("okTarget") is True and (v74m.get("tap4") or {}).get("okTarget") is True
            and v74m.get("tapN1") == 1 and v74m.get("tapN2") == 2
            and v74m.get("tapAfterText") == 3 and v74m.get("tapAfterText2") == 4 and v74m.get("lastFocused") is True
            and v74m.get("moreOpened") is True and v74m.get("back1") is True and v74m.get("moreClosedByBack") is True and v74m.get("stillEditor") is True
            and v74m.get("moreOpened2") is True and v74m.get("moreClosedOnView") is True and v74m.get("viewAfterNav") == "notebooks"
            and v74m.get("back2") is True and v74m.get("viewAfterBack2") == "notebooks", v74m))

        # 41. v1.3.75 audio timeline: [mm:ss] markers in transcript are clickable, open audio modal at timestamp, segment list highlights + click-to-seek, plain transcript not decorated
        v75 = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const o = {};
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [
            { id:'b_audio75', type:'file', x:20, y:20, w:150, h:128, asset:'assetTEST75', name:'面聊记录.m4a', size:12345, displaySize:'12.1 KB', segments:[{t:15,text:'大家好，今天聊三件事'},{t:65,text:'第二部分：排期'}] },
            { id:'b_ts75', type:'text', x:20, y:170, w:600, html:'<div><b>逐字稿</b></div><div>[00:15] 大家好，今天聊三件事</div><div>[01:05] 第二部分：排期</div>', audioAsset:'assetTEST75' },
            { id:'b_ts75_plain', type:'text', x:20, y:300, w:600, html:'<div>[00:15] 没有绑定录音的普通文本</div>' }
          ];
          B.renderCanvas();
          await wait(180);
          const tsBlock = document.querySelector('.block[data-id="b_ts75"]');
          const spans = tsBlock.querySelectorAll('.audio-ts');
          o.tsCount = spans.length;
          o.tsTexts = Array.from(spans).map(s => s.textContent).join('|');
          o.tsSecs = Array.from(spans).map(s => s.dataset.ts).join(',');
          o.plainCount = document.querySelectorAll('.block[data-id="b_ts75_plain"] .audio-ts').length;
          o.plainText = document.querySelector('.block[data-id="b_ts75_plain"] .b-text').textContent;
          spans[1].click();
          await wait(260);
          o.modalOpen = !document.querySelector('#modal-overlay').hidden;
          o.modalTitle = document.querySelector('#modal-title').textContent;
          o.segCount = document.querySelectorAll('.audio-seg').length;
          o.segLabels = Array.from(document.querySelectorAll('.audio-seg')).map(x => x.querySelector('.audio-seg-t').textContent + ':' + x.dataset.t).join('|');
          o.startAttr = document.querySelector('.audio-preview').dataset.start;
          o.startOn = Array.from(document.querySelectorAll('.audio-seg')).map(x => x.classList.contains('is-on') ? '1' : '0').join('');
          o.startPast = Array.from(document.querySelectorAll('.audio-seg')).map(x => x.classList.contains('is-past') ? '1' : '0').join('');
          document.querySelectorAll('.audio-seg')[0].click();
          await wait(120);
          o.afterClickSeg0 = Array.from(document.querySelectorAll('.audio-seg')).map(x => x.classList.contains('is-on') ? '1' : '0').join('');
          document.querySelector('#modal-overlay [data-k="close"]').click();
          await wait(180);
          o.closed = document.querySelector('#modal-overlay').hidden;
          const card = document.querySelector('.block[data-id="b_audio75"] .b-card') || document.querySelector('.block[data-id="b_audio75"]');
          card.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(240);
          o.cardOpen = !document.querySelector('#modal-overlay').hidden;
          o.cardSegs = document.querySelectorAll('.audio-seg').length;
          o.cardStart = document.querySelector('.audio-preview')?.dataset.start;
          o.cardNoOn = document.querySelectorAll('.audio-seg.is-on').length === 0;
          document.querySelector('#modal-overlay [data-k="close"]').click();
          await wait(150);
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.75 audio timeline: transcript [mm:ss] spans, click opens modal at 01:05 with highlighted segment, clicking segment seeks/highlights, plain text untouched, audio card dblclick lists segments",
            v75.get("tsCount") == 2 and v75.get("tsTexts") == "[00:15]|[01:05]" and v75.get("tsSecs") == "15,65"
            and v75.get("plainCount") == 0 and v75.get("plainText") == "[00:15] 没有绑定录音的普通文本"
            and v75.get("modalOpen") is True and v75.get("modalTitle") == "面聊记录.m4a"
            and v75.get("segCount") == 2 and v75.get("segLabels") == "00:15:15|01:05:65"
            and v75.get("startAttr") == "65" and v75.get("startOn") == "01" and v75.get("startPast") == "10"
            and v75.get("afterClickSeg0") == "10" and v75.get("closed") is True
            and v75.get("cardOpen") is True and v75.get("cardSegs") == 2 and v75.get("cardStart") == "" and v75.get("cardNoOn") is True, v75))

        # 42. v1.3.75 block right-click menu lean: cut / copy / paste first, no font-size/heading/alignment list;
        #     selection copy, paste at selection, cut removes selection, no-selection copies whole block
        v75ctx = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const o = {};
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          try {
            Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
              writeText: async (t) => { window.__clipTest = String(t); },
              readText: async () => String(window.__clipTest || ''),
            } });
          } catch (e) { o.clipMockErr = String(e); }
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [{ id:'b_ctx75', type:'text', x:20, y:20, w:520, html:'<p>吃饭了今天吃面</p>' }];
          B.renderCanvas();
          await wait(160);
          const selText = (text, sub, fromEnd) => {
            const ed = document.querySelector('.block[data-id="b_ctx75"] .b-text');
            const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
            let n, node = null;
            while ((n = walker.nextNode())) { if ((n.nodeValue || '').includes(sub)) { node = n; break; } }
            if (!node) return false;
            const idx = fromEnd ? node.nodeValue.lastIndexOf(sub) : node.nodeValue.indexOf(sub);
            const r = document.createRange();
            r.setStart(node, idx); r.setEnd(node, idx + sub.length);
            const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
            return true;
          };
          const menuLabels = () => Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim());
          const clickMenu = (label) => {
            const it = Array.from(document.querySelectorAll('#menu .ctx-item')).find(x => x.textContent.trim() === label);
            if (it) { it.click(); return true; }
            return false;
          };
          o.sel1 = selText('', '今天', false);
          B.blockMenu('b_ctx75', 100, 100);
          await wait(80);
          const labels1 = menuLabels();
          o.labels1 = labels1.join('|');
          o.hasCutCopyPaste = labels1.includes('剪切') && labels1.includes('复制') && labels1.includes('粘贴');
          o.noBloat = !labels1.some(x => /字号|标题 [123]|正文|左对齐|居中|右对齐|项目符号|编号列表|上标|下标/.test(x));
          o.menuCount = labels1.length;
          o.clickedCopy = clickMenu('复制');
          await wait(90);
          o.clipAfterCopy = window.__clipTest;
          o.sel2 = selText('', '吃面', false);
          window.__clipTest = '（加餐）';
          B.blockMenu('b_ctx75', 100, 100);
          await wait(70);
          o.clickedPaste = clickMenu('粘贴');
          await wait(140);
          const ed2 = document.querySelector('.block[data-id="b_ctx75"] .b-text');
          o.textAfterPaste = ed2.textContent;
          o.sel3 = selText('', '吃饭了', false);
          B.blockMenu('b_ctx75', 100, 100);
          await wait(70);
          o.clickedCut = clickMenu('剪切');
          await wait(150);
          const ed3 = document.querySelector('.block[data-id="b_ctx75"] .b-text');
          o.clipAfterCut = window.__clipTest;
          o.textAfterCut = ed3.textContent;
          getSelection()?.removeAllRanges();
          B.blockMenu('b_ctx75', 100, 100);
          await wait(70);
          const labels2 = menuLabels();
          o.noSelLabels = labels2.join('|');
          o.clickedCopyAll = clickMenu(labels2.find(x => x.startsWith('复制')) || '复制整段文字');
          await wait(90);
          o.clipWhole = window.__clipTest;
          o.menuHidden = document.querySelector('#menu').hidden;
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          window.__fmtBusyUntil = 0;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.75 context menu: cut/copy/paste at top, no font-size/heading/alignment bloat; selection copy works, paste replaces selection, cut copies and removes, no-selection copies whole block",
            v75ctx.get("sel1") is True and v75ctx.get("hasCutCopyPaste") is True and v75ctx.get("noBloat") is True and v75ctx.get("menuCount", 99) <= 16
            and v75ctx.get("clickedCopy") is True and v75ctx.get("clipAfterCopy") == "今天"
            and v75ctx.get("sel2") is True and v75ctx.get("clickedPaste") is True and "（加餐）" in (v75ctx.get("textAfterPaste") or "")
            and "吃饭了今天" in (v75ctx.get("textAfterPaste") or "")
            and v75ctx.get("sel3") is True and v75ctx.get("clickedCut") is True and v75ctx.get("clipAfterCut") == "吃饭了"
            and "吃饭了" not in (v75ctx.get("textAfterCut") or "") and "（加餐）" in (v75ctx.get("textAfterCut") or "")
            and "剪切（先选中文字）" in (v75ctx.get("noSelLabels") or "") and "复制整段文字" in (v75ctx.get("noSelLabels") or "")
            and v75ctx.get("clickedCopyAll") is True and "（加餐）" in (v75ctx.get("clipWhole") or "")
            and v75ctx.get("menuHidden") is True, v75ctx))

        # 43. v1.3.75 undo for pasted image: image + auto caption share one undo frame; empty caption removal leaves no frame; one undo removes image; paste in text block pushes snapshot before paste
        v75u = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [{ id:'b_u43', type:'text', x:20, y:20, w:520, html:'<p>底稿</p>' }];
          B.renderCanvas();
          await wait(160);
          st.S.undo.length = 0; st.S.redo.length = 0;
          const img = B.addBlock('image', {}, { dataUrl:'data:image/gif;base64,R0lGODlhAQABAAAAACw=', caption:'', w:200 });
          const cap = B.addTextBelow(img.id, { placeholder:'在下方写点说明…' });
          o.undoAfterInsert = st.S.undo.length;
          const capEd = document.querySelector('.block[data-id="' + cap.id + '"] .b-text');
          capEd.focus();
          await wait(60);
          o.undoBeforeBlur = st.S.undo.length;
          capEd.blur();
          await wait(180);
          o.capRemoved = !st.currentPage().blocks.some(b => b.id === cap.id);
          o.undoAfterBlur = st.S.undo.length;
          o.imageKept = st.currentPage().blocks.some(b => b.id === img.id);
          o.undoOnce = st.undo();
          await wait(200);
          const p2 = st.currentPage();
          o.afterUndoTypes = p2.blocks.map(b => b.type).join(',');
          o.afterUndoHasImage = p2.blocks.some(b => b.id === img.id);
          const ed = document.querySelector('.block[data-id="b_u43"] .b-text');
          ed.focus();
          st.S.undo.length = 0; st.S.redo.length = 0;
          const dt = new DataTransfer();
          dt.setData('text/plain', '粘贴内容');
          const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
          o.pasteDispatched = ed.dispatchEvent(ev);
          await wait(200);
          o.undoAfterPaste = st.S.undo.length;
          o.textAfterPaste = ed.textContent;
          o.pasteUndo = st.undo();
          await wait(200);
          o.textAfterPasteUndo = document.querySelector('.block[data-id="b_u43"] .b-text').textContent;
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.75 undo pasted image: single undo frame for image+auto caption, empty caption blur adds no frame, one undo removes image, paste text pushes snapshot and undo restores",
            v75u.get("undoAfterInsert") == 1 and v75u.get("undoBeforeBlur") == 1 and v75u.get("capRemoved") is True
            and v75u.get("undoAfterBlur") == 1 and v75u.get("imageKept") is True and v75u.get("undoOnce") is True
            and v75u.get("afterUndoTypes") == "text" and v75u.get("afterUndoHasImage") is False
            and v75u.get("undoAfterPaste", 0) >= 1
            and "粘贴内容" in (v75u.get("textAfterPaste") or "") and v75u.get("pasteUndo") is True
            and v75u.get("textAfterPasteUndo") == "底稿", v75u))

        # 44. v1.3.76 mobile cold start: never expose the editor (blank block / last page) while the boot splash fades out
        c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const p = st.currentPage();
          p.blocks = [{ id:'b_blank44', type:'text', x:40, y:40, w:520, html:'' }];
          B.renderCanvas();
          await st.saveNow();
          return 1;
        })()""", True)
        c.call("Page.enable")
        c.call("Page.addScriptToEvaluateOnNewDocument", {"source": r"""
window.__inkFrames = [];
(function(){
  var rec = function(){
    var b = document.body;
    if (!b) { requestAnimationFrame(rec); return; }
    var sp = document.getElementById('boot-splash');
    var op = sp ? parseFloat(getComputedStyle(sp).opacity) || 0 : 0;
    var ed = document.querySelector('#app > #editor');
    window.__inkFrames.push({ sp: !!sp, op: op, view: b.dataset.view || '', edVis: !!(ed && getComputedStyle(ed).display !== 'none') });
    if (window.__inkFrames.length < 500) requestAnimationFrame(rec);
  };
  requestAnimationFrame(rec);
})();
"""})
        c.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True})
        c.call("Page.reload", {"ignoreCache": True})
        v76 = None
        for _ in range(80):
            time.sleep(0.25)
            try:
                v76 = json.loads(c.ev("""JSON.stringify((function(){
                  var fr = window.__inkFrames || [];
                  if (!fr.length || document.readyState !== 'complete') return null;
                  var sp = document.getElementById('boot-splash');
                  if (sp) return null;
                  var ed = document.querySelector('#app > #editor');
                  var home = document.getElementById('m-home');
                  var bad = fr.filter(function(f){ return f.edVis || f.view === 'editor'; });
                  var revealed = fr.filter(function(f){ return !f.sp || f.op < 0.95; });
                  var revealedBad = bad.filter(function(f){ return !f.sp || f.op < 0.95; });
                  return {
                    revealed: revealed.length,
                    frames: fr.length,
                    view: document.body.dataset.view,
                    homeVis: !!(home && getComputedStyle(home).display !== 'none'),
                    edHidden: !(ed && getComputedStyle(ed).display !== 'none'),
                    editorFrames: bad.length,
                    revealedEditorFrames: revealedBad.length,
                    firstBad: revealedBad.slice(0, 3),
                    sample: fr.slice(0, 4)
                  };
                })())""") or "null")
            except Exception:
                v76 = None
            if v76 and v76.get("view"):
                break
        time.sleep(0.4)
        if v76:
            v76b = json.loads(c.ev("""JSON.stringify((function(){
              var fr = window.__inkFrames || [];
              var bad = fr.filter(function(f){ return f.edVis || f.view === 'editor'; });
              var revealed = fr.filter(function(f){ return !f.sp || f.op < 0.95; });
              var revealedBad = bad.filter(function(f){ return !f.sp || f.op < 0.95; });
              return { frames: fr.length, revealed: revealed.length, revealedEditorFrames: revealedBad.length, firstBad: revealedBad.slice(0, 3) };
            })())"""))
            v76["revealedEditorFrames"] = v76b.get("revealedEditorFrames")
            v76["revealed"] = v76b.get("revealed")
            v76["frames"] = v76b.get("frames")
            v76["firstBad"] = v76b.get("firstBad")
        checks.append(("v1.3.76 mobile cold start: launch view (home) applied before boot splash fades out, editor never visible (no blank block / last page flash)",
            bool(v76) and v76.get("view") == "home" and v76.get("homeVis") is True and v76.get("edHidden") is True
            and v76.get("revealedEditorFrames") == 0 and v76.get("revealed", 0) >= 1 and v76.get("frames", 0) >= 3, v76))

        # 45. v1.3.77 attachments: combo items & file cards support save-as / copy / open-with-system (context menu, ... button, preview modal)
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        c.ev("document.body.dataset.view = 'editor'")
        time.sleep(0.25)
        v77 = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const o = {};
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [
            { id:'b_combo77', type:'combo', x:20, y:20, w:460, html:'<div>铜锁</div>', items:[
              { kind:'file', asset:'assetKEY77', name:'铜锁密钥.key', size:1234 },
              { kind:'image', asset:'', name:'截图.png', dataUrl:'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }
            ] },
            { id:'b_file77', type:'file', x:20, y:280, w:150, h:128, asset:'assetATT77', name:'附件.pdf', size:2048 }
          ];
          B.renderCanvas();
          await wait(240);
          const menuLabels = () => Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim());
          const closeMenu = () => { const m = document.querySelector('#menu'); if (m) m.hidden = true; };
          const lastToast = () => { const t = document.querySelectorAll('#toasts .toast'); return t.length ? t[t.length - 1].textContent : ''; };
          // 图文块附件项：⋯ 按钮 + 右键菜单
          const moreBtn = document.querySelector('.block[data-id="b_combo77"] .combo-item[data-i="0"] .combo-item-more');
          o.hasMoreBtn = !!moreBtn;
          moreBtn.click();
          await wait(90);
          const labels1 = menuLabels();
          o.moreLabels = labels1.join('|');
          closeMenu();
          document.querySelector('.block[data-id="b_combo77"] .combo-item[data-i="0"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 120 }));
          await wait(90);
          const labels2 = menuLabels();
          o.ctxLabels = labels2.join('|');
          o.ctxHasSave = labels2.includes('另存为…');
          o.ctxHasCopy = labels2.includes('复制附件');
          o.ctxHasOpen = labels2.includes('用系统程序打开');
          o.ctxHasRemove = labels2.includes('从本块移除');
          o.blockMenuNotOpened = !labels2.includes('创建副本');
          closeMenu();
          // 双击附件项 → 预览弹窗带 另存为 / 复制附件 / 用系统程序打开
          document.querySelector('.block[data-id="b_combo77"] .combo-item[data-i="0"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(240);
          o.comboModalTitle = document.querySelector('#modal-title')?.textContent || '';
          o.comboFoot = ['saveas','copy','open'].map(k => !!document.querySelector('#modal-overlay [data-k="' + k + '"]')).join(',');
          document.querySelector('#modal-overlay [data-k="saveas"]')?.click();
          await wait(180);
          o.comboSaveToast = lastToast();
          document.querySelector('#modal-overlay [data-k="close"]')?.click();
          await wait(160);
          o.modalClosed1 = document.querySelector('#modal-overlay').hidden;
          // 仅 dataUrl 的图片项：浏览器调试环境走 <a download> 下载
          document.querySelector('.block[data-id="b_combo77"] .combo-item[data-i="1"]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(240);
          o.imgFoot = ['saveas','copy','open'].map(k => !!document.querySelector('#modal-overlay [data-k="' + k + '"]')).join(',');
          document.querySelector('#modal-overlay [data-k="saveas"]')?.click();
          await wait(180);
          o.imgSaveToast = lastToast();
          document.querySelector('#modal-overlay [data-k="close"]')?.click();
          await wait(140);
          // 单文件块右键菜单 + 双击预览
          B.blockMenu('b_file77', 100, 100);
          await wait(90);
          const labels3 = menuLabels();
          o.fileMenuLabels = labels3.join('|');
          o.fileMenuHasSave = labels3.includes('另存为…');
          o.fileMenuHasCopy = labels3.includes('复制附件');
          o.fileMenuHasOpen = labels3.includes('用系统程序打开');
          o.fileMenuHasGrid = labels3.includes('整理文件为网格');
          closeMenu();
          document.querySelector('.block[data-id="b_file77"] .b-card').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
          await wait(240);
          o.fileModalTitle = document.querySelector('#modal-title')?.textContent || '';
          o.fileBodyText = document.querySelector('#modal-overlay .doc-empty')?.textContent || '';
          o.fileFoot = ['saveas','copy','open'].map(k => !!document.querySelector('#modal-overlay [data-k="' + k + '"]')).join(',');
          o.fileFootText = Array.from(document.querySelectorAll('#modal-foot .btn')).map(b => b.textContent.trim()).join('|');
          document.querySelector('#modal-overlay [data-k="close"]')?.click();
          await wait(140);
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.77 attachments: combo item ... button & right-click offer save-as/copy/open/remove, preview modal saves (browser download toast) and image dataUrl downloads, file block menu + preview offer save-as/copy/open",
            v77.get("hasMoreBtn") is True
            and "另存为…" in (v77.get("moreLabels") or "") and "复制附件" in (v77.get("moreLabels") or "") and "从本块移除" in (v77.get("moreLabels") or "")
            and v77.get("ctxHasSave") is True and v77.get("ctxHasCopy") is True and v77.get("ctxHasOpen") is True
            and v77.get("ctxHasRemove") is True and v77.get("blockMenuNotOpened") is True
            and v77.get("comboModalTitle") == "铜锁密钥.key" and v77.get("comboFoot") == "true,true,true"
            and "另存为失败" in (v77.get("comboSaveToast") or "")
            and v77.get("modalClosed1") is True
            and v77.get("imgFoot") == "true,false,false" and "已开始下载「截图.png」" in (v77.get("imgSaveToast") or "")
            and v77.get("fileMenuHasSave") is True and v77.get("fileMenuHasCopy") is True
            and v77.get("fileMenuHasOpen") is True and v77.get("fileMenuHasGrid") is True
            and v77.get("fileModalTitle") == "附件.pdf" and "另存" in (v77.get("fileBodyText") or "")
            and v77.get("fileFoot") == "true,true,true"
            and v77.get("fileFootText") == "关闭|另存为…|复制附件|用系统程序打开", v77))

        # 46. v1.3.78 cloud sync guide: in-app summary & link in sync settings modal
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        c.ev("document.body.dataset.view = 'editor'")
        time.sleep(0.2)
        v78 = json.loads(c.ev("""(async function(){
          const SY = await import('./js/sync.js');
          const o = {};
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          SY.openSyncModal();
          await wait(240);
          const det = document.querySelector('#modal-overlay details.sync-help');
          o.hasHelp = !!det;
          o.title = document.querySelector('#modal-title')?.textContent || '';
          if (det) det.open = true;
          await wait(80);
          const txt = det ? det.textContent.replace(/\\s+/g, ' ') : '';
          o.hasJianguoyun = txt.includes('坚果云');
          o.hasAppPassword = txt.includes('应用密码') && txt.includes('不是登录密码');
          o.hasDavFree = txt.includes('1 GB') && txt.includes('3 GB') && txt.includes('199.90');
          o.hasCos = txt.includes('腾讯云 COS') && txt.includes('私有读写');
          o.hasCosPrice = txt.includes('0.118') && txt.includes('0.5 元/GB') && txt.includes('50 GB');
          o.hasMinPerm = txt.includes('GetObject') && txt.includes('PutObject') && txt.includes('inknote/*');
          const btn = document.querySelector('#modal-overlay [data-k="help"]');
          o.hasBtn = !!btn;
          if (btn) btn.click();
          await wait(160);
          o.modalStillOpen = !document.querySelector('#modal-overlay').hidden;
          document.querySelector('#modal-overlay [data-k="cancel"]')?.click();
          await wait(120);
          o.closed = document.querySelector('#modal-overlay').hidden;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.78 cloud sync guide: in-app summary covers Jianguoyun WebDAV & COS pricing/permissions with full-guide button",
            v78.get("hasHelp") is True and v78.get("title") == "云同步设置"
            and v78.get("hasJianguoyun") is True and v78.get("hasAppPassword") is True and v78.get("hasDavFree") is True
            and v78.get("hasCos") is True and v78.get("hasCosPrice") is True and v78.get("hasMinPerm") is True
            and v78.get("hasBtn") is True and v78.get("modalStillOpen") is True and v78.get("closed") is True, v78))

        # 47. v1.3.79 links: pasted URLs become clickable anchors, single click opens (even while editing), right-click offers open/copy
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        c.ev("document.body.dataset.view = 'editor'")
        time.sleep(0.2)
        v79 = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          window.__opened = [];
          const oldOpen = window.open;
          window.open = (u) => { window.__opened.push(String(u)); return null; };
          p.blocks = [
            { id:'b_link79', type:'text', x:20, y:20, w:640, html:'官网 https://example.com/a?b=1&c=2 和 https://example.com/x。后面没有链接' }
          ];
          B.renderCanvas();
          await wait(240);
          const root = document.querySelector('.block[data-id="b_link79"]');
          const links = () => Array.from(root.querySelectorAll('.b-text a[href]'));
          o.linkCount = links().length;
          o.href0 = links()[0]?.getAttribute('href') || '';
          o.href1 = links()[1]?.getAttribute('href') || '';
          o.text1 = links()[1]?.textContent || '';
          o.rel = links()[0]?.getAttribute('rel') || '';
          o.cursor = links()[0] ? getComputedStyle(links()[0]).cursor : '';
          const ed = root.querySelector('.b-text');
          ed.focus();
          links()[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await wait(80);
          o.opened1 = window.__opened.slice();
          // 拖选文字时单击不跳转
          const r = document.createRange(); r.selectNodeContents(links()[1]);
          const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
          links()[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await wait(80);
          o.openedAfterSel = window.__opened.length;
          sel.removeAllRanges();
          // 右键链接菜单
          B.blockMenu('b_link79', 100, 100, links()[0]);
          await wait(100);
          o.menu = Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim()).join('|');
          document.querySelector('#menu').hidden = true;
          // 粘贴纯网址 → 直接成为可点击链接
          ed.focus();
          const range = document.createRange(); range.selectNodeContents(ed); range.collapse(false);
          const s2 = getSelection(); s2.removeAllRanges(); s2.addRange(range);
          const dt = new DataTransfer();
          dt.setData('text/plain', 'https://example.org/paste-test');
          ed.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
          await wait(160);
          const pastedA = Array.from(ed.querySelectorAll('a[href]')).filter(a => a.getAttribute('href') === 'https://example.org/paste-test');
          o.pastedLink = pastedA.length === 1;
          o.pastedText = pastedA[0]?.textContent || '';
          // 纯函数校验：& 保留、中文句号不进链接
          const dec = B.decorate('见 https://a.example/x?y=1&z=2，完');
          o.bareAmp = dec.includes('href="https://a.example/x?y=1&amp;z=2"');
          o.bareTrim = !dec.includes('z=2，');
          window.open = oldOpen;
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.79 links: URL auto-linkified, click opens even in edit mode (no jump while selecting text), context menu has open/copy link, pasting a bare URL creates an anchor",
            v79.get("linkCount") == 2 and v79.get("href0") == "https://example.com/a?b=1&c=2"
            and v79.get("href1") == "https://example.com/x" and v79.get("text1") == "https://example.com/x"
            and "noopener" in (v79.get("rel") or "") and v79.get("cursor") == "pointer"
            and v79.get("opened1") == ["https://example.com/a?b=1&c=2"] and v79.get("openedAfterSel") == 1
            and "打开链接" in (v79.get("menu") or "") and "复制链接地址" in (v79.get("menu") or "")
            and v79.get("pastedLink") is True and v79.get("pastedText") == "https://example.org/paste-test"
            and v79.get("bareAmp") is True and v79.get("bareTrim") is True, v79))

        # 48. v1.3.79 combo layout: text top/bottom/left/right × items grid/row/col via layout menu
        v79b = json.loads(c.ev("""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [{
            id:'b_combo79', type:'combo', x:20, y:20, w:560, html:'<div>布局测试文字</div>',
            items:[
              { kind:'file', asset:'a79.pdf', name:'报告.pdf', size:100 },
              { kind:'file', asset:'b79.pdf', name:'合同.pdf', size:100 },
              { kind:'image', asset:'c79.png', name:'截图.png', dataUrl:'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }
            ]
          }];
          B.renderCanvas();
          await wait(240);
          const block = () => document.querySelector('.block[data-id="b_combo79"]');
          const host = () => block()?.querySelector('.combo-host');
          o.structure = !!host()?.querySelector('.combo-body > .combo-text') && !!host()?.querySelector('.combo-body > .combo-items');
          o.defPos = host()?.dataset.pos; o.defFlow = host()?.dataset.flow;
          const flexOf = () => getComputedStyle(host().querySelector('.combo-body')).flexDirection;
          const dispOfItems = () => getComputedStyle(host().querySelector('.combo-items')).display;
          o.defFlex = flexOf();
          const clickLayout = async () => { host().querySelector('.combo-layout').click(); await wait(90); return Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim()); };
          const pick = async (sub) => { const items = Array.from(document.querySelectorAll('#menu .ctx-item')); const el = items.find(x => x.textContent.includes(sub)); if (!el) return false; el.click(); await wait(90); return true; };
          const menu = await clickLayout();
          o.menu = menu.join('|');
          o.pickLeft = await pick('文字在左，附件在右');
          o.posLeft = host().dataset.pos; o.flexLeft = flexOf();
          await clickLayout(); o.pickBottom = await pick('文字在下，附件在上'); o.posBottom = host().dataset.pos; o.flexBottom = flexOf();
          await clickLayout(); o.pickRight = await pick('文字在右，附件在左'); o.posRight = host().dataset.pos; o.flexRight = flexOf();
          await clickLayout(); o.pickRow = await pick('附件横排一行'); o.flowRow = host().dataset.flow; o.dispRow = dispOfItems();
          await clickLayout(); o.pickCol = await pick('附件竖排一列'); o.flowCol = host().dataset.flow;
          await clickLayout(); o.pickTop = await pick('文字在上，附件在下'); o.posBackTop = host().dataset.pos; o.flexBackTop = flexOf();
          await clickLayout(); o.pickGrid = await pick('附件网格排列'); o.flowBackGrid = host().dataset.flow;
          o.bLayout = p.blocks[0].layout; o.bFlow = p.blocks[0].itemsFlow;
          o.itemsCount = block().querySelectorAll('.combo-item').length;
          o.text = block().querySelector('.combo-text')?.textContent.trim();
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.79 combo layout: text can sit top/bottom/left/right of attachments, attachments can flow grid/row/col, persisted on block without losing items or text",
            v79b.get("structure") is True and v79b.get("defPos") == "top" and v79b.get("defFlow") == "grid" and v79b.get("defFlex") == "column"
            and "文字在左，附件在右" in (v79b.get("menu") or "") and "文字在下，附件在上" in (v79b.get("menu") or "")
            and "文字在右，附件在左" in (v79b.get("menu") or "") and "文字在上，附件在下" in (v79b.get("menu") or "")
            and "附件横排一行" in (v79b.get("menu") or "") and "附件竖排一列" in (v79b.get("menu") or "") and "附件网格排列" in (v79b.get("menu") or "")
            and v79b.get("pickLeft") is True and v79b.get("posLeft") == "left" and v79b.get("flexLeft") == "row"
            and v79b.get("pickBottom") is True and v79b.get("posBottom") == "bottom" and v79b.get("flexBottom") == "column-reverse"
            and v79b.get("pickRight") is True and v79b.get("posRight") == "right" and v79b.get("flexRight") == "row-reverse"
            and v79b.get("pickRow") is True and v79b.get("flowRow") == "row" and v79b.get("dispRow") == "flex"
            and v79b.get("pickCol") is True and v79b.get("flowCol") == "col"
            and v79b.get("pickTop") is True and v79b.get("posBackTop") == "top" and v79b.get("flexBackTop") == "column"
            and v79b.get("pickGrid") is True and v79b.get("flowBackGrid") == "grid"
            and v79b.get("bLayout") == "top" and v79b.get("bFlow") == "grid"
            and v79b.get("itemsCount") == 3 and v79b.get("text") == "布局测试文字", v79b))

        # 49. v1.3.79 update notes across versions: upgrading from an older version lists every intermediate version's notes
        v79c = json.loads(c.ev("""(async function(){
          const up = await import('./js/update.js');
          const o = {};
          const pack = up.collectUpdateNotes('1.3.70', '1.3.78');
          o.span = pack.span;
          o.versions = pack.versions.map(v => v.version).join(',');
          const html = up.updateNotesHtml(pack.versions);
          o.sections = (html.match(/class="upd-ver"/g) || []).length;
          o.has78 = html.includes('v1.3.78') && html.includes('v1.3.71') && html.includes('v1.3.73');
          o.hasDates = html.includes('upd-ver-date') && /2026-12-\\d{2}/.test(html);
          o.allNotes = pack.versions.every(v => (v.notes || '').length > 10);
          const one = up.collectUpdateNotes('1.3.77', '1.3.78');
          o.oneSpan = one.span;
          o.oneHtmlHasSection = up.updateNotesHtml(one.versions).includes('upd-ver');
          const unknown = up.collectUpdateNotes('', '1.3.78', '兜底');
          o.unknownSpan = unknown.span;
          const fallback = up.collectUpdateNotes('1.3.77', '1.3.99', '仅最新一版的说明');
          o.fbSpan = fallback.span; o.fbFirst = fallback.versions[0].version; o.fbNotes = fallback.versions[0].notes;
          o.fbHtml = up.updateNotesHtml(fallback.versions).includes('仅最新一版的说明');
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.79 update notes span versions: from 1.3.70 to 1.3.78 lists all 8 intermediate versions with notes, single-step stays one block, missing/fallback handled",
            v79c.get("span") == 8 and v79c.get("versions") == "1.3.78,1.3.77,1.3.76,1.3.75,1.3.74,1.3.73,1.3.72,1.3.71"
            and v79c.get("sections") == 8 and v79c.get("has78") is True and v79c.get("hasDates") is True and v79c.get("allNotes") is True
            and v79c.get("oneSpan") == 1 and v79c.get("oneHtmlHasSection") is False
            and v79c.get("unknownSpan") == 1
            and v79c.get("fbSpan", 0) >= 2 and v79c.get("fbFirst") == "1.3.99" and v79c.get("fbNotes") == "仅最新一版的说明" and v79c.get("fbHtml") is True, v79c))

        # 50. v1.3.80 first screen: one Menu entry, 8-ish toolbar buttons, insert/more menus, first-run strip, principles
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        c.ev("document.body.dataset.view = 'editor'")
        time.sleep(0.2)
        v80 = json.loads(c.ev(r"""(async function(){
          const st = await import('./js/store.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
          const o = {};
          const mbarItems = Array.from(document.querySelectorAll('#mbar .mbar-item'));
          o.mbarVisible = mbarItems.filter(vis).map(b => b.dataset.menu).join(',');
          o.legacyMenus = ['file','home','insert','draw','history','view','help'].every(k => !!document.querySelector('#mbar [data-menu="' + k + '"]'));
          const tbAll = Array.from(document.querySelectorAll('#toolbar button'));
          const tbVis = tbAll.filter(vis);
          o.tbVisCount = tbVis.length;
          o.tbVisKeys = tbVis.map(b => (b.dataset.act || b.id || b.dataset.rail || b.title || '').trim()).join('|');
          o.tbNoOld = !tbAll.filter(vis).some(b => ['image','file','combo','ink','code','redo'].includes(b.dataset.act));
          o.hiddenAnchors = ['image','file','combo','ink','code','redo'].every(a => !!document.querySelector('#toolbar [data-act="' + a + '"]'));
          const labels = () => Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim());
          document.querySelector('#mbar [data-menu="all"]').click();
          await wait(90);
          const all = labels();
          o.allMenu = all.join('|');
          document.querySelector('#menu').hidden = true;
          document.querySelector('#toolbar [data-act="insert-menu"]').click();
          await wait(90);
          const ins = labels();
          o.insertMenu = ins.join('|');
          document.querySelector('#menu').hidden = true;
          document.querySelector('#toolbar [data-act="more"]').click();
          await wait(90);
          const more = labels();
          o.moreMenu = more.join('|');
          document.querySelector('#menu').hidden = true;
          // 首启引导条（fresh 数据未 onboarded）
          const fr = document.querySelector('#first-run');
          o.frExists = !!fr;
          o.frVisible = !!fr && vis(fr);
          o.frText = fr ? fr.textContent.replace(/\s+/g, ' ') : '';
          if (fr) { fr.querySelector('[data-fr="import"]').click(); await wait(160); }
          o.importModalTitle = document.querySelector('#modal-title')?.textContent || '';
          o.importModalText = (document.querySelector('#modal-body')?.textContent || '').replace(/\s+/g, ' ');
          document.querySelector('#modal-overlay [data-k="cancel"]')?.click();
          await wait(120);
          if (fr) { fr.querySelector('[data-fr="close"]').click(); await wait(100); }
          o.frHiddenAfterClose = !!fr && fr.hidden === true;
          o.onboarded = st.S.db.prefs.onboarded === true;
          // 帮助菜单 + 产品原则弹窗
          document.querySelector('#mbar [data-menu="help"]').click();
          await wait(70);
          const help = labels();
          o.helpMenu = help.join('|');
          document.querySelector('#menu').hidden = true;
          window.__inkQuickStart();
          await wait(160);
          o.quickTitle = document.querySelector('#modal-title')?.textContent || '';
          const qtxt = (document.querySelector('#modal-overlay .quickstart')?.textContent || '').replace(/\s+/g, ' ');
          o.quickOk = qtxt.includes('导入文件') && qtxt.includes('编辑页面') && qtxt.includes('多设备同步（可选）');
          o.quickPlain = !/最擅长|3 秒|态度/.test(qtxt);
          document.querySelector('#modal-foot [data-k="ok"]')?.click();
          await wait(100);
          // 还原
          delete st.S.db.prefs.onboarded;
          if (fr) fr.hidden = false;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.80/81 first screen: single Menu entry with consolidated menu, <=10 visible toolbar controls + insert/more menus, plain first-run strip, quick-start modal (no principles/plain copy)",
            v80.get("mbarVisible") == "all" and v80.get("legacyMenus") is True
            and v80.get("tbVisCount", 99) <= 10 and "insert-menu" in (v80.get("tbVisKeys") or "") and v80.get("tbNoOld") is True and v80.get("hiddenAnchors") is True
            and "新建页面" in (v80.get("allMenu") or "") and "导入…" in (v80.get("allMenu") or "") and "云同步与配对…" in (v80.get("allMenu") or "") and "产品原则" not in (v80.get("allMenu") or "")
            and "显示/隐藏笔记本" in (v80.get("allMenu") or "") and "流式视图（线性整理）" in (v80.get("allMenu") or "") and "模板库" not in (v80.get("allMenu") or "")
            and "图片" in (v80.get("insertMenu") or "") and "附件" in (v80.get("insertMenu") or "") and "录音" in (v80.get("insertMenu") or "") and "代码块" in (v80.get("insertMenu") or "")
            and "模板库" in (v80.get("moreMenu") or "") and "系统 OCR（图片转文字）" in (v80.get("moreMenu") or "")
            and "流式视图（线性整理）" not in (v80.get("moreMenu") or "") and "切换主题" not in (v80.get("moreMenu") or "") and "检查更新" not in (v80.get("moreMenu") or "")
            and v80.get("frExists") is True and v80.get("frVisible") is True
            and "Word、Excel、OneNote" in (v80.get("frText") or "") and "导入文件" in (v80.get("frText") or "") and "新建页面" in (v80.get("frText") or "") and "查看示例" in (v80.get("frText") or "")
            and v80.get("importModalTitle") == "导入" and "OneNote" in (v80.get("importModalText") or "")
            and v80.get("frHiddenAfterClose") is True and v80.get("onboarded") is True
            and "快速上手" in (v80.get("helpMenu") or "") and "产品原则" not in (v80.get("helpMenu") or "")
            and v80.get("quickTitle") == "快速上手" and v80.get("quickOk") is True and v80.get("quickPlain") is True, v80))

        # 51. v1.3.80 mobile first screen: 3 bottom tabs (templates moved into 更多), value-prop home copy
        c.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True})
        time.sleep(0.35)
        v80m = json.loads(c.ev(r"""(async function(){
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
          const o = {};
          o.navVisible = Array.from(document.querySelectorAll('#m-navbar .mnav')).filter(vis).map(b => b.dataset.mnav).join(',');
          o.tplExistsHidden = !!document.querySelector('#m-navbar .mnav[data-mnav="templates"]') && !vis(document.querySelector('#m-navbar .mnav[data-mnav="templates"]'));
          o.navCount = document.querySelectorAll('#m-navbar .mnav').length;
          document.querySelector('#m-more')?.click();
          await wait(100);
          const more = Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim());
          o.moreHasTpl = more.includes('模板库');
          o.moreHasSync = more.some(x => x.includes('云同步与配对'));
          o.moreHasQuick = more.includes('快速上手');
          o.moreHasChangelog = more.includes('更新内容');
          document.querySelector('#menu').hidden = true;
          o.homeSub = document.querySelector('#m-home .home-sub')?.textContent || '';
          o.homeSub2 = document.querySelector('#m-home .home-sub2')?.textContent || '';
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.80 mobile first screen: bottom nav reduced to 笔记本/页面/搜索 (模板 moved into 更多), home headline says Word/Excel/OneNote value prop",
            v80m.get("navVisible") == "notes,pages,search" and v80m.get("tplExistsHidden") is True and v80m.get("navCount") == 4
            and v80m.get("moreHasTpl") is True and v80m.get("moreHasSync") is True and v80m.get("moreHasQuick") is True and v80m.get("moreHasChangelog") is True
            and "Word / Excel / OneNote" in (v80m.get("homeSub") or "") and "本地笔记" in (v80m.get("homeSub") or ""), v80m))

        # 52. v1.3.80 sync quick entry: hero + 2 big buttons, advanced collapsed, one-paste pairing (INKPAIR2) with legacy compat
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        v80s = json.loads(c.ev(r"""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          const P = await import('./js/pairing.js');
          const SY = await import('./js/sync.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const p1 = await P.createPairing({ v:1, provider:'cos', bucket:'b-125', region:'ap-guangzhou', id:'AKID', key:'SECRET', davUrl:'', davUser:'', davKey:'', e2eeOn:false, e2eePass:'' });
          const packed = P.packPairing(p1.code, p1.blob);
          o.packedPrefix = packed.slice(0, 9);
          o.packedHasCode = packed.includes(p1.code.replace('-', ''));
          const un = P.unpackPairing(packed);
          o.unPackedOk = un.blob === p1.blob && P.normalizeCode(un.code) === P.normalizeCode(p1.code);
          const back = await P.openPairing(un.code, un.blob);
          o.roundtrip = back.bucket === 'b-125' && back.key === 'SECRET' && back.provider === 'cos';
          const oldUn = P.unpackPairing(p1.blob);
          o.oldCompat = oldUn.code === '' && oldUn.blob === p1.blob;
          let bad = ''; try { P.unpackPairing('hello'); } catch (e) { bad = String(e.message || e); }
          o.badRejected = bad.includes('配对文本格式不对');
          SY.openSyncModal();
          await wait(320);
          const ov = document.querySelector('#modal-overlay');
          o.hasHero = !!ov.querySelector('.sync-hero');
          o.bigBtns = Array.from(ov.querySelectorAll('.sync-big')).map(b => b.dataset.k).join(',');
          o.advClosed = !!ov.querySelector('#sync-advanced') && ov.querySelector('#sync-advanced').open === false;
          o.pairHidden = ov.querySelector('#sync-pair-box')?.hidden === true;
          o.legacyPresent = ['.spp-tab', '#e2ee-on', '#sync-e2ee-pass', '[data-k="doctor"]', '[data-k="pair-gen"]', '[data-k="pair-import"]', '#pair-all-out', '#pair-all-in', 'details.sync-help'].every(s => !!ov.querySelector(s));
          o.firstTab = ov.querySelector('.spp-tab')?.dataset.provider;
          o.steps = ov.querySelectorAll('.sync-steps li').length;
          ov.querySelector('[data-k="quick-cloud"]').click();
          await wait(150);
          o.advOpened = ov.querySelector('#sync-advanced').open === true;
          o.pairStillHidden = ov.querySelector('#sync-pair-box').hidden === true;
          ov.querySelector('[data-k="quick-pair"]').click();
          await wait(150);
          o.pairShown = ov.querySelector('#sync-pair-box').hidden === false;
          o.pairHasTextarea = !!ov.querySelector('#pair-all-in') && !!ov.querySelector('#pair-all-out');
          ov.querySelector('#pair-all-in').value = packed;
          document.querySelector('#modal-overlay [data-k="cancel"]')?.click();
          await wait(100);
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.80 sync quick entry: two big actions (pair / connect cloud), advanced collapsed by default and opens on demand, pair box toggles, INKPAIR2 one-paste text roundtrips and stays INKPAIR1-compatible",
            v80s.get("packedPrefix") == "INKPAIR2." and v80s.get("packedHasCode") is True and v80s.get("unPackedOk") is True and v80s.get("roundtrip") is True
            and v80s.get("oldCompat") is True and v80s.get("badRejected") is True
            and v80s.get("hasHero") is True and v80s.get("bigBtns") == "quick-pair,quick-cloud"
            and v80s.get("advClosed") is True and v80s.get("pairHidden") is True and v80s.get("legacyPresent") is True
            and v80s.get("firstTab") == "webdav" and v80s.get("steps", 0) >= 3
            and v80s.get("advOpened") is True and v80s.get("pairStillHidden") is True
            and v80s.get("pairShown") is True and v80s.get("pairHasTextarea") is True, v80s))

        # 53. v1.3.82 version badge opens 更新内容: clickable top-right button, dialog lists all versions newest first, menu entries
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        v82 = json.loads(c.ev(r"""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const el = document.querySelector('#mbar-ver');
          o.tag = el?.tagName || '';
          o.title = el?.getAttribute('title') || '';
          o.clickable = !!el && el.tagName === 'BUTTON';
          el?.click();
          await wait(180);
          o.modalTitle = document.querySelector('#modal-title')?.textContent || '';
          const list = Array.from(document.querySelectorAll('#modal-overlay .changelog-list .upd-ver'));
          o.count = list.length;
          o.first = (list[0]?.querySelector('.upd-ver-title')?.firstChild?.textContent || '').trim();
          o.hasRecent = list.some(x => x.textContent.includes('v1.3.81')) && list.some(x => x.textContent.includes('v1.3.80'));
          o.hasTitles = list.length > 0 && list.every(x => /^v\d+\.\d+\.\d+$/.test((x.querySelector('.upd-ver-title')?.firstChild?.textContent || '').trim()));
          o.dates = list.map(x => x.querySelector('.upd-ver-date')?.textContent || '');
          o.allDated = o.dates.length > 0 && o.dates.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
          o.firstDate = o.dates[0] || '';
          o.v83Sections = Array.from(list[0]?.querySelectorAll('.upd-sec h5') || []).map(x => x.textContent.trim()).join('|');
          o.scrollable = (document.querySelector('#modal-overlay .changelog-list')?.scrollHeight || 0) > 300;
          o.hasNotes = list.every(x => (x.querySelector('.upd-ver-body')?.textContent || '').length > 10);
          const check = document.querySelector('#modal-foot [data-k="check-update"]');
          o.hasCheck = check?.textContent === '检查更新';
          check?.click();
          o.checking = check?.disabled && check.textContent === '正在检查…';
          document.querySelector('#modal-foot [data-k="ok"]')?.click();
          await wait(100);
          o.closed = document.querySelector('#modal-overlay').hidden === true;
          document.querySelector('#mbar [data-menu="all"]').click();
          await wait(80);
          o.allHas = Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim()).includes('更新内容');
          document.querySelector('#menu').hidden = true;
          document.querySelector('#mbar [data-menu="help"]').click();
          await wait(80);
          o.helpHas = Array.from(document.querySelectorAll('#menu .ctx-item')).map(x => x.textContent.trim()).includes('更新内容');
          document.querySelector('#menu').hidden = true;
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.82 version badge opens 更新内容: clickable top-right button, dialog lists versions newest first (all with notes), entries in 菜单/帮助/mobile 更多",
            v82.get("tag") == "BUTTON" and v82.get("title") == "查看更新内容和检查更新" and v82.get("clickable") is True
            and v82.get("hasCheck") is True and v82.get("checking") is True
            and v82.get("modalTitle") == "更新内容" and v82.get("count", 0) >= 30 and v82.get("first") == "v" + json.loads((ROOT / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8-sig"))["version"]
            and v82.get("hasRecent") is True and v82.get("hasTitles") is True and v82.get("hasNotes") is True and v82.get("scrollable") is True
            and v82.get("allDated") is True and v82.get("firstDate") == "2027-01-02"
            and v82.get("v83Sections") == "新功能|改进|修复"
            and v82.get("closed") is True and v82.get("allHas") is True and v82.get("helpHas") is True, v82))

        # 54. v1.3.83 cold start: first-run strip in place before boot splash fades (no layout jump)
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        c.ev("""(async function(){
          const st = await import('./js/store.js');
          st.S.db.prefs.onboarded = false;
          await st.saveNow();
          return 1;
        })()""", True)
        c.call("Page.enable")
        c.call("Page.addScriptToEvaluateOnNewDocument", {"source": r"""
window.__inkFrames54 = [];
(function(){
  var rec = function(){
    var b = document.body;
    if (!b) { requestAnimationFrame(rec); return; }
    var sp = document.getElementById('boot-splash');
    var op = sp ? parseFloat(getComputedStyle(sp).opacity) || 0 : 0;
    var fr = document.getElementById('first-run');
    var ed = document.getElementById('editor');
    window.__inkFrames54.push({ sp: !!sp, op: op, frHidden: fr ? fr.hidden === true : null,
      edH: ed ? Math.round(ed.getBoundingClientRect().height) : 0 });
    if (window.__inkFrames54.length < 500) requestAnimationFrame(rec);
  };
  requestAnimationFrame(rec);
})();
"""})
        c.call("Page.reload", {"ignoreCache": True})
        v83boot = None
        for _ in range(80):
            time.sleep(0.25)
            try:
                v83boot = json.loads(c.ev("""JSON.stringify((function(){
                  var fr = window.__inkFrames54 || [];
                  if (!fr.length || document.readyState !== 'complete') return null;
                  if (document.getElementById('boot-splash')) return null;
                  var revealed = fr.filter(function(f){ return !f.sp || f.op < 0.95; });
                  var frBad = revealed.filter(function(f){ return f.frHidden !== false; });
                  var hs = revealed.map(function(f){ return f.edH; }).filter(function(x){ return x > 0; });
                  var jump = hs.length > 1 ? Math.max.apply(null, hs) - Math.min.apply(null, hs) : 0;
                  var el = document.getElementById('first-run');
                  return { frames: fr.length, revealed: revealed.length, frBad: frBad.length, jump: jump,
                           lastFrHidden: el ? el.hidden === true : null };
                })())""", True))
                if v83boot: break
            except Exception:
                pass
        checks.append(("v1.3.83 first-open no flash: first-run strip visible from the first frame after splash fade, no editor height jump",
            v83boot is not None and v83boot.get("frames", 0) >= 3 and v83boot.get("revealed", 0) >= 1
            and v83boot.get("frBad") == 0 and v83boot.get("jump", 999) <= 8 and v83boot.get("lastFrHidden") is False, v83boot))

        # 55. v1.3.83 silent update download switch + three-section notes renderer
        v83u = json.loads(c.ev(r"""(async function(){
          const U = await import('./js/update.js');
          const o = {};
          o.defOn = U.autoDownloadEnabled() === true;
          U.setAutoDownload(false); o.offOk = U.autoDownloadEnabled() === false;
          U.setAutoDownload(true); o.onOk = U.autoDownloadEnabled() === true;
          o.hasSilent = typeof U.silentDownload === 'function';
          const h = U.renderNotesHtml({ sections: { '新功能':['甲'], '改进':['乙'], '修复':['丙'] } });
          o.secs = ['新功能','改进','修复'].every(k => h.includes('<h5>' + k + '</h5>') && h.includes('<li>'));
          const leg = U.renderNotesHtml({ notes:'- 旧条目\n- 第二条' });
          o.legacy = leg.includes('旧条目') && !leg.includes('upd-sec');
          U.openUpdateSourceModal();
          await new Promise(r => setTimeout(r, 140));
          const sw = document.querySelector('#modal-overlay #upd-auto-dl');
          o.hasSwitch = !!sw; o.switchChecked = !!sw && sw.checked === true;
          document.querySelector('#modal-overlay [data-k="cancel"]')?.click();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.83 silent download: default on, toggle persisted, update settings switch, three-section notes renderer with legacy fallback",
            v83u.get("defOn") is True and v83u.get("offOk") is True and v83u.get("onOk") is True and v83u.get("hasSilent") is True
            and v83u.get("secs") is True and v83u.get("legacy") is True and v83u.get("hasSwitch") is True and v83u.get("switchChecked") is True, v83u))

        # 56. v1.3.83 modal closes floating toolbars and stacks above them
        v83z = json.loads(c.ev(r"""(async function(){
          const u = await import('./js/util.js'); u.closeModal();
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const bar = document.getElementById('sel-bar');
          const menu = document.getElementById('menu');
          const mf = document.getElementById('m-fmt');
          if (bar) bar.hidden = false;
          if (menu) menu.hidden = false;
          if (mf) mf.hidden = false;
          u.openModal({ title:'浮层检查', body:'<div>ok</div>', foot:'' });
          await wait(140);
          o.selBarHidden = bar ? bar.hidden === true : true;
          o.menuHidden = menu ? menu.hidden === true : true;
          o.modalZ = Number(getComputedStyle(document.getElementById('modal-overlay')).zIndex) || 0;
          o.selZ = bar ? (Number(getComputedStyle(bar).zIndex) || 0) : 0;
          o.above = o.modalZ > o.selZ;
          u.closeModal();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.83 modal layering: opening a modal hides selection bar / context menu / mobile format bar and stacks above floating toolbars",
            v83z.get("selBarHidden") is True and v83z.get("menuHidden") is True and v83z.get("above") is True, v83z))

        # 57. v1.3.83 online grid -> preview table (flat nested text) -> back to online, with undo
        v83g = json.loads(c.ev(r"""(async function(){
          const st = await import('./js/store.js');
          const B = await import('./js/blocks.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          const p = st.currentPage();
          const saved = JSON.stringify(p.blocks || []);
          p.blocks = [{ id:'b_g83', type:'grid', x:20, y:20, w:620, headerRow:true, cols:2,
            rows:[['A','B'],[{ text:'说明', table:{ rows:[['子1','子2']], cols:2 } },'']] }];
          B.renderCanvas();
          await wait(220);
          const cur = () => p.blocks[0]; // 预览转在线会生成新块 id，按位置取当前块
          o.btn = !!document.querySelector('.block[data-id="b_g83"] [data-g="to-preview"]');
          document.querySelector('.block[data-id="b_g83"] [data-g="to-preview"]')?.click();
          await wait(240);
          o.afterType = cur()?.type;
          o.row1 = cur()?.sheets?.[0]?.rows?.[1]?.[0] || '';
          o.hasToGrid = !!document.querySelector('.block[data-id="b_g83"] [data-t="to-grid"]');
          document.querySelector('.block[data-id="b_g83"] [data-t="to-grid"]')?.click();
          await wait(240);
          o.backType = cur()?.type;
          st.undo();
          await wait(240);
          o.undoType = cur()?.type;
          p.blocks = JSON.parse(saved || '[]');
          B.renderCanvas();
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.83 grid -> preview table: toolbar button converts to table (nested subtable text flattened), can convert back, undo restores",
            v83g.get("btn") is True and v83g.get("afterType") == "table" and "子1\t子2" in (v83g.get("row1") or "")
            and v83g.get("hasToGrid") is True and v83g.get("backType") == "grid" and v83g.get("undoType") == "table", v83g))

        # 58. v1.3.84 mobile search overlay: close button + touch hints, Android back closes overlay (not exit app), view switch / modal close it too
        c.call("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 844, "deviceScaleFactor": 2, "mobile": True})
        time.sleep(0.3)
        v84 = json.loads(c.ev(r"""(async function(){
          const SH = await import('./js/shell.js');
          const U = await import('./js/util.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const vis = (el) => { if (!el) return false; const cs = getComputedStyle(el); const r = el.getBoundingClientRect(); return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
          const ov = document.getElementById('search-overlay');
          const open = async () => { document.querySelector('#m-navbar [data-mnav="search"]').click(); await wait(80); return ov.hidden === false; };
          const o = {};
          ov.hidden = true;
          SH.setView('home', true);
          await wait(380); // 等视图切换的点击穿透保护结束
          o.opened = await open();
          o.homeView = document.body.dataset.view;
          o.closeBtn = vis(document.getElementById('search-close'));
          o.kbdHidden = !vis(document.querySelector('.search-input-row kbd'));
          o.desktopHintHidden = !vis(document.querySelector('.search-foot .search-kbd-hint'));
          o.touchHintShown = vis(document.querySelector('.search-foot .search-touch-hint'));
          o.backHandled = window.__inknoteBack() === true;
          o.closedByBack = ov.hidden === true;
          o.stillHome = document.body.dataset.view === 'home';
          await open();
          document.getElementById('search-close')?.click();
          await wait(60);
          o.closedByX = ov.hidden === true;
          await open();
          SH.setView('notebooks', true);
          await wait(60);
          o.closedByView = ov.hidden === true;
          await open();
          U.openModal({ title: '关闭搜索检查', body: '<div>ok</div>', foot: '' });
          await wait(100);
          o.closedByModal = ov.hidden === true;
          U.closeModal();
          ov.hidden = true;
          SH.setView('home', true);
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.84 mobile search overlay: close x + touch hints (no desktop Esc/Enter hints), Android back closes overlay without exiting, view switch and modal also close it",
            v84.get("opened") is True and v84.get("homeView") == "home" and v84.get("closeBtn") is True
            and v84.get("kbdHidden") is True and v84.get("desktopHintHidden") is True and v84.get("touchHintShown") is True
            and v84.get("backHandled") is True and v84.get("closedByBack") is True and v84.get("stillHome") is True
            and v84.get("closedByX") is True and v84.get("closedByView") is True and v84.get("closedByModal") is True, v84))

        # 59. v1.3.84 idle flicker: sync pull applies in place (no full page reload), preserves local prefs and updates baseHash
        c.call("Emulation.setDeviceMetricsOverride", {"width": 1400, "height": 900, "deviceScaleFactor": 1, "mobile": False})
        v84s = json.loads(c.ev(r"""(async function(){
          const SY = await import('./js/sync.js');
          const st = await import('./js/store.js');
          const api = await import('./js/api.js');
          const wait = (ms) => new Promise(r => setTimeout(r, ms));
          const o = {};
          window.__syncNoReloadMarker = 'alive';
          const disk = JSON.parse(await api.loadDb());
          const savedPages = JSON.stringify(st.S.db.pages || {});
          const savedCfg = JSON.stringify(st.S.db.prefs?.sync || {});
          const localTheme = st.S.db.prefs?.theme || '';
          // 模拟下载了有页面的快照，本机内存缺少这些页面
          st.S.db.pages = {};
          await SY.applyPull({ rev: 999, hash: 'testhash84', database: JSON.stringify(disk) });
          await wait(120);
          o.quiet = !document.querySelector('#toasts').textContent.includes('测试合并完成');
          o.markerAlive = window.__syncNoReloadMarker === 'alive';
          o.pagesRestored = Object.keys(st.S.db.pages || {}).length === Object.keys(disk.pages || {}).length && Object.keys(st.S.db.pages || {}).length > 0;
          o.themeKept = (st.S.db.prefs?.theme || '') === localTheme;
          o.baseHash = st.S.db.prefs?.sync?.baseHash || '';
          o.rev = st.S.db.prefs?.sync?.rev || 0;
          st.S.db.pages = JSON.parse(savedPages || '{}');
          st.S.db.prefs.sync = JSON.parse(savedCfg || '{}');
          return JSON.stringify(o);
        })()""", True))
        checks.append(("v1.3.84 idle flicker: sync pull updates S.db in place without page reload, restores pages, keeps local prefs and advances baseHash",
            v84s.get("quiet") is True and v84s.get("markerAlive") is True and v84s.get("pagesRestored") is True and v84s.get("themeKept") is True
            and v84s.get("baseHash") == "testhash84" and v84s.get("rev") == 999, v84s))

        failed = [n for n, ok, _ in checks if not ok]
        for n, ok, detail in checks:
            print(("PASS " if ok else "FAIL ") + n + " :: " + str(detail)[:900])
        print(json.dumps({"ok": not failed, "checks": len(checks), "failed": failed}, ensure_ascii=False))
        return 0 if not failed else 1
    finally:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            httpd.shutdown()
        except Exception:
            pass
        time.sleep(0.3)
        shutil.rmtree(profile, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
