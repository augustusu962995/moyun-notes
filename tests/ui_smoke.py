#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Headless Chrome UI smoke test for InkNote (stdlib + websocket-client).

Checks:
  1. format bar visible (width > 0) with 31 buttons
  2. selected text -> superscript button works
  3. caret in block (no selection) -> center-align applies to whole block
  4. "显示的笔记本" modal rows use flex layout and checkbox aligns with name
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

        self.ws = websocket.create_connection(ws_url, timeout=30)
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
        # 1. format bar layout + 31 buttons
        st = json.loads(c.ev("""JSON.stringify((function(){
            var row=document.querySelector('#fmt-row');
            return {w:row?row.clientWidth:0, btns:row?row.querySelectorAll('.fmt-btn').length:0};
        })())"""))
        checks.append(("format bar visible + 31 buttons", st["w"] > 200 and st["btns"] == 31, st))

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
        c.ev("document.querySelector('#fmt-row .fmt-btn[data-c=\"superscript\"]').click()")
        time.sleep(0.15)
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
        c.ev("document.querySelector('#fmt-row .fmt-btn[data-c=\"justifyCenter\"]').click()")
        time.sleep(0.15)
        html2 = c.ev("document.querySelector('.b-text[contenteditable]').innerHTML")
        checks.append(("caret only -> align center whole block", "text-align: center" in html2, html2[:90]))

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

        failed = [n for n, ok, _ in checks if not ok]
        for n, ok, detail in checks:
            print(("PASS " if ok else "FAIL ") + n + " :: " + str(detail)[:160])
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
