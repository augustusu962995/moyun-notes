"""Run python tests/large_notes.py (same dependencies as ui_smoke.py)."""
import json
import subprocess
import tempfile
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from ui_smoke import Handler, CDP, find_chrome


def exercise(c):
    for _ in range(100):
        if c.ev("!!document.querySelector('#blocks .b-text[contenteditable]')"):
            break
        time.sleep(.1)
    else:
        raise RuntimeError("app not ready")
    stats = c.ev("""(async () => {
      const B = await import('./js/blocks.js'), st = await import('./js/store.js');
      (await import('./js/util.js')).closeModal();
      const p = st.currentPage();
      p.title = '合成大页';
      p.blocks = Array.from({length: 800}, (_, i) =>
        ({id:'sample'+i, type:'text', html:'编辑样例'+i, x:0, y:i*75, w:380}));
      B.setLayout('canvas');
      const sheet = document.querySelector('#sheet');
      const last = document.querySelector('#blocks').lastElementChild;
      // DOM order must not dictate the location of the next block.
      last.parentNode.prepend(last);
      last.querySelector('.b-text[contenteditable]').innerHTML += '<br>测试'.repeat(10);
      const bottom = p.blocks.at(-1).y + last.offsetHeight;
      const query = document.querySelector;
      let lookups = 0;
      document.querySelector = function(s) {
        if (s.includes('.block[data-id=')) lookups++;
        return query.call(this, s);
      };
      const measure = fn => {
        const times = [];
        for (let n=0; n<7; n++) {
          const start = performance.now();
          fn();
          times.push(performance.now()-start);
        }
        return +times.sort((a,b)=>a-b)[3].toFixed(2);
      };
      try {
        const growMs = measure(B.growSheet), spotMs = measure(B.nextSpot);
        return {blocks:p.blocks.length, growMs, spotMs, lookups,
          fits: parseFloat(sheet.style.minHeight) >= bottom+40,
          placement: B.nextSpot().y === bottom+22};
      } finally { document.querySelector = query; }
    })()""", True)
    print(stats, flush=True)
    assert stats["fits"] and stats["placement"]
    c.ev("""(() => {
      const ed = document.querySelector('[data-id="sample0"] .b-text[contenteditable]');
      ed.focus();
      getSelection().collapse(ed.firstChild, ed.firstChild.length);
    })()""")
    c.call("Input.imeSetComposition", {"text": "zhong", "selectionStart": 5, "selectionEnd": 5})
    c.call("Input.insertText", {"text": "中"})
    c.call("Input.insertText", {"text": "文"})
    result = c.ev("""(async () => {
      const st = await import('./js/store.js'), api = await import('./js/api.js');
      const p = st.currentPage(), html = () => p.blocks[0].html;
      const edited = html();
      await st.saveNow();
      const saved = JSON.parse(await api.loadDb()).pages[p.id].blocks[0].html;
      st.undo();
      const undone = html();
      st.redo();
      return {edited, saved, undone, redone:html()};
    })()""", True)
    print(ascii(result))
    assert result["edited"] == result["saved"] == result["redone"] == "编辑样例0中文"
    assert result["undone"] == "编辑样例0"
    clicks = c.ev("""(async () => {
      const st = await import('./js/store.js');
      const area = document.querySelector('#blocks');
      const block = area.querySelector('[data-id="sample0"]');
      const r = block.getBoundingClientRect();
      const click = x => area.dispatchEvent(new MouseEvent('click', {
        bubbles:true, clientX:x, clientY:r.top+10
      }));
      click(r.right+6);
      const selected = st.S.selBlock, before = st.currentPage().blocks.length;
      click(r.right+60);
      return {selected, before, after:st.currentPage().blocks.length};
    })()""", True)
    print(clicks)
    assert clicks == {"selected": "sample0", "before": 800, "after": 801}
    assert stats["lookups"] == 0, "per-block document scans"


def main():
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server, \
            tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{server.server_port}/index.html"
        with subprocess.Popen([find_chrome(), "--headless=new", "--disable-gpu",
                               "--remote-debugging-port=0", "--window-size=1400,900",
                               f"--user-data-dir={profile}", url],
                              stderr=subprocess.DEVNULL) as proc:
            try:
                port = Path(profile) / "DevToolsActivePort"
                for _ in range(100):
                    time.sleep(.1)
                    if not port.exists():
                        continue
                    endpoint = "http://127.0.0.1:" + port.read_text().splitlines()[0]
                    with urllib.request.urlopen(endpoint + "/json", timeout=3) as response:
                        for tab in json.load(response):
                            if tab["url"] == url:
                                return exercise(CDP(tab["webSocketDebuggerUrl"]))
                raise RuntimeError("Chrome not ready")
            finally:
                proc.terminate()
                server.shutdown()


if __name__ == "__main__":
    main()
