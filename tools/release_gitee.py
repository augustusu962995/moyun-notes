# -*- coding: utf-8 -*-
"""发布新版到 Gitee：创建 release → 上传 exe 附件 → 更新 update/latest.json → 校验。

用法：
  python tools/release_gitee.py --version 1.3.3 --notes "说明" [--token xxx] [--skip-release]

为什么这样发：
  Gitee 的 raw 直链对脚本下载有反爬（403），而 **release 附件匿名可下且走 CDN**；
  清单放在仓库 update/latest.json，客户端用 contents API（匿名可读）取回。
  所以 latest.json 里的 url 永远指向 release 附件地址。
  附件放在 inknote-dist 独立仓库：主库 1GB 附件配额已耗尽，清单仍在 inknote。
"""
import argparse, base64, hashlib, io, json, os, re, shutil, subprocess, sys, time
import urllib.parse, urllib.request

OWNER = "one1eno"
REPO = "inknote"          # 清单仓库（客户端固定从这里读 update/latest.json）
DIST_REPO = "inknote"  # 安装包与清单同放主库：旧版本已清理、1GB 配额已释放，2026-12-09 起合并回单仓库
TAG_PREFIX = "v"
# 历史版本与历史安装包全部保留，不自动删除任何旧 release
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO_DIR = os.environ.get("INKNOTE_DIST_REPO", "D:/inknote-release")
EXE_SRC = r"D:/迅雷下载/墨云笔记.exe"
APK_SRC = r"D:/迅雷下载/墨云笔记-安卓版.apk"
API = "https://gitee.com/api/v5"


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def api(path, token, method="GET", data=None, files=None):
    url = f"{API}{path}"
    sep = "&" if "?" in url else "?"
    if token:
        url = f"{url}{sep}access_token={token}"
    if method == "GET":
        req = urllib.request.Request(url, headers={"User-Agent": "InkNote-Release/1.0"})
    elif files is not None:
        boundary = "----inknote" + str(int(time.time() * 1000))
        body = io.BytesIO()
        for k, v in (data or {}).items():
            body.write(f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode())
        for field, (fname, content) in files.items():
            body.write(
                f"--{boundary}\r\nContent-Disposition: form-data; name=\"{field}\"; filename=\"{fname}\"\r\n"
                f"Content-Type: application/octet-stream\r\n\r\n".encode()
            )
            body.write(content)
            body.write(b"\r\n")
        body.write(f"--{boundary}--\r\n".encode())
        req = urllib.request.Request(
            url, data=body.getvalue(), method="POST",
            headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "User-Agent": "InkNote-Release/1.0"},
        )
    else:
        payload = dict(data or {})
        req = urllib.request.Request(
            url, data=json.dumps(payload).encode(), method=method,
            headers={"Content-Type": "application/json", "User-Agent": "InkNote-Release/1.0"},
        )
    with urllib.request.urlopen(req, timeout=120) as r:
        txt = r.read().decode("utf-8", "replace")
    try:
        return json.loads(txt)
    except Exception:
        return {"raw": txt[:400]}


def git(args, cwd=REPO_DIR):
    r = subprocess.run(["git"] + args, cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        print("git", " ".join(args), "->", r.stderr.strip()[:300])
    return r.returncode == 0


def _files(version, exe_size, exe_sha):
    files = {"windows": {
        "url": f"https://gitee.com/{OWNER}/{DIST_REPO}/releases/download/v{version}/inknote-{version}.exe",
        "size": exe_size, "sha256": exe_sha,
    }}
    if os.path.exists(APK_SRC):
        files["android"] = {
            "url": f"https://gitee.com/{OWNER}/{DIST_REPO}/releases/download/v{version}/inknote-{version}.apk",
            "size": os.path.getsize(APK_SRC), "sha256": sha256_of(APK_SRC),
        }
    return files


def list_attach_files(repo, rid, token):
    try:
        arr = api(f"/repos/{OWNER}/{repo}/releases/{rid}/attach_files", token)
        return arr if isinstance(arr, list) else []
    except Exception as e:
        print("⚠ 读取已有附件列表失败：", str(e)[:140])
        return []


def remote_sha256(url):
    req = urllib.request.Request(url, headers={"User-Agent": "InkNote-Release/1.0"})
    h = hashlib.sha256()
    with urllib.request.urlopen(req, timeout=180) as r:
        while True:
            b = r.read(1 << 20)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--notes", default="常规更新与问题修复")
    ap.add_argument("--token", default=os.environ.get("GITEE_TOKEN", ""))
    ap.add_argument("--skip-release", action="store_true", help="只更新清单，不建 release")
    a = ap.parse_args()

    # The Gitee release tag belongs to master. The corresponding source
    # tag must already point at the exact main commit being distributed.
    tag = TAG_PREFIX + a.version
    def source_git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()
    def ref_commit(ref):
        try:
            return source_git("rev-parse", "--verify", ref + "^{commit}")
        except Exception:
            return ""
    head = ref_commit("HEAD")
    tag_commit = ref_commit("refs/tags/" + tag)
    if not tag_commit:
        print("请先在干净的 main 分支创建对应源码标签", tag)
        return 1
    if source_git("branch", "--show-current") != "main" or source_git("status", "--porcelain"):
        print("请先提交 main 上的改动，保持工作区干净后再发布")
        return 1
    # 已有标签绝不移动：允许标签指向当前 HEAD 或 HEAD 的祖先（构建提交可在已有标签之后）
    if tag_commit != head:
        r = subprocess.run(["git", "merge-base", "--is-ancestor", tag_commit, head], cwd=ROOT)
        if r.returncode != 0:
            print("标签", tag, "不在当前 main 历史中，停止发布")
            return 1
    token = a.token
    if not token:
        tf = os.path.join(ROOT, "tools", ".gitee_token")
        if os.path.exists(tf):
            token = io.open(tf, encoding="utf-8").read().strip()
    if not token:
        print("缺少令牌：用 --token 或写 tools/.gitee_token")
        return 1
    if not os.path.exists(EXE_SRC):
        print("找不到 exe:", EXE_SRC)
        return 1

    size = os.path.getsize(EXE_SRC)
    digest = sha256_of(EXE_SRC)
    print(f"exe {size/1048576:.1f} MB  sha256={digest[:16]}…")

    attach_name = f"inknote-{a.version}.exe"
    exe_url = f"https://gitee.com/{OWNER}/{DIST_REPO}/releases/download/{tag}/{attach_name}"
    if not a.skip_release:
        # 幂等：同名 release 已存在（例如上次上传附件时遇到 5xx 中断）就复用，不重复创建
        existing = None
        try:
            rels = api(f"/repos/{OWNER}/{DIST_REPO}/releases?per_page=100", token)
            if isinstance(rels, list):
                existing = next((r for r in rels if r.get("tag_name") == tag), None)
        except Exception as e:
            print("⚠ 查询已有 release 失败（继续尝试创建）：", str(e)[:120])
        if existing:
            rel = existing
            print("复用已有 release:", tag, "id=", rel.get("id"))
            cur_body = (rel.get("body") or "").replace("\r\n", "\n").strip()
            if cur_body != a.notes.strip() or rel.get("name") != f"墨云笔记 {tag}":
                api(f"/repos/{OWNER}/{DIST_REPO}/releases/{rel.get('id')}", token, "PATCH",
                    {"name": f"墨云笔记 {tag}", "body": a.notes})
                print("已更新 release 名称/更新说明")
        else:
            rel = api(f"/repos/{OWNER}/{DIST_REPO}/releases", token, "POST",
                      {"tag_name": tag, "name": f"墨云笔记 {tag}", "body": a.notes, "target_commitish": "master"})
        rid = rel.get("id")
        if not rid:
            print("创建 release 失败：", str(rel)[:300])
            return 1
        print("release id:", rid)
        # 附件按内容校验：同名附件先比对 SHA-256，一致跳过；不一致则替换该同名附件（不动其他版本和历史附件）
        existing_assets = {x.get("name"): x for x in list_attach_files(DIST_REPO, rid, token) if x.get("name")}

        def upload(name, content):
            local_sha = hashlib.sha256(content).hexdigest()
            old = existing_assets.get(name)
            if old:
                url = old.get("browser_download_url") or ""
                try:
                    remote_sha = remote_sha256(url) if url else ""
                except Exception as e:
                    print("读取已有附件失败：", name, str(e)[:140])
                    remote_sha = ""
                if remote_sha == local_sha:
                    print("附件内容一致，跳过：", name)
                    return url
                aid = old.get("id")
                if not aid:
                    print("已有同名附件但无法获取 ID，停止以免覆盖失败：", name)
                    return None
                print("已有同名附件内容不一致，替换为本次构建：", name, aid)
                api(f"/repos/{OWNER}/{DIST_REPO}/releases/{rid}/attach_files/{aid}", token, "DELETE")
                existing_assets.pop(name, None)
            for attempt in range(3):
                try:
                    up = api(f"/repos/{OWNER}/{DIST_REPO}/releases/{rid}/attach_files", token, "POST",
                             {"access_token": token}, {"file": (name, content)})
                except Exception as e:
                    up = {"err": str(e)[:160]}
                    print(f"附件上传异常（第 {attempt + 1} 次）：", str(e)[:160])
                if up.get("browser_download_url"):
                    return up.get("browser_download_url")
                print("附件上传失败：", str(up)[:200])
                time.sleep(2 + attempt * 2)
            return None

        up_url = upload(attach_name, open(EXE_SRC, "rb").read())
        if not up_url:
            print("exe 附件上传失败，清单未更新；修好网络后重跑本命令即可（会复用已有 release）")
            return 1
        print("附件:", up_url)

        if os.path.exists(APK_SRC):
            apk_url = upload(f"inknote-{a.version}.apk", open(APK_SRC, "rb").read())
            if apk_url:
                print("APK:", apk_url)
            else:
                print("APK 上传失败：清单未更新；修好网络后重跑本命令即可（会跳过已上传的 exe）")
                return 1
        else:
            print("找不到 APK，仅 Windows 清单不会生成；请确认 APK 路径：", APK_SRC)
            return 1

    # 清单（客户端走 contents API 读这个文件）
    os.makedirs(os.path.join(REPO_DIR, "update"), exist_ok=True)
    files = _files(a.version, size, digest)
    manifest = {
        "version": a.version,
        "notes": a.notes,
        "publishedAt": int(time.time() * 1000),
        "files": files,
    }
    io.open(os.path.join(REPO_DIR, "update", "latest.json"), "w", encoding="utf-8", newline="\n").write(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    )
    git(["add", "-A"])
    git(["commit", "-m", f"release {a.version}"])
    if not git(["push", "origin", "master"]):
        print("推送清单失败")
        return 1
    print("清单已推送 →", f"{OWNER}/{REPO}/update/latest.json")

    # 客户端内置兜底清单：即使 Gitee API 被限流，软件仍能发现新版本。
    # 同步回写 ui/js/builtin-update.js 的 version/notes/size/sha256。
    try:
        builtin = os.path.join(ROOT, "ui", "js", "builtin-update.js")
        if os.path.exists(builtin):
            src = io.open(builtin, encoding="utf-8").read()
            src = re.sub(r'version:\s*"[^"]*"', f'version: "{a.version}"', src, count=1)
            notes_js = json.dumps(a.notes, ensure_ascii=False)
            # 用 lambda 返回替换串：re.sub 的替换串会把 \n 等反斜杠转义解释成真实换行，导致 JS 字符串断行报语法错
            src = re.sub(r'notes:\s*"(?:\\.|[^"\\])*"', lambda _m: f'notes: {notes_js}', src, count=1, flags=re.S)
            src = re.sub(r'(windows:\s*\{[^}]*?url:\s*)"[^"]*"', rf'\g<1>"{files["windows"]["url"]}"', src, count=1, flags=re.S)
            src = re.sub(r'(windows:\s*\{[^}]*?size:)\s*\d+', rf'\g<1> {size}', src, count=1, flags=re.S)
            src = re.sub(r'(windows:\s*\{[^}]*?sha256:)\s*"[^"]*"', rf'\g<1> "{digest}"', src, count=1, flags=re.S)
            if os.path.exists(APK_SRC):
                asize = os.path.getsize(APK_SRC)
                ash = sha256_of(APK_SRC)
                src = re.sub(r'(android:\s*\{[^}]*?url:\s*)"[^"]*"', rf'\g<1>"{files["android"]["url"]}"', src, count=1, flags=re.S)
                src = re.sub(r'(android:\s*\{[^}]*?size:)\s*\d+', rf'\g<1> {asize}', src, count=1, flags=re.S)
                src = re.sub(r'(android:\s*\{[^}]*?sha256:)\s*"[^"]*"', rf'\g<1> "{ash}"', src, count=1, flags=re.S)
            io.open(builtin, "w", encoding="utf-8", newline="\n").write(src)
            print("✔ 内置兜底清单已同步")
    except Exception as e:
        print("⚠ 内置清单回写失败：", str(e)[:160])

    # 从 CHANGELOG.md 重新生成内置版本记录（跨多版本更新时逐版本展示更新说明）
    try:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        import gen_changelog
        gen_changelog.generate()
    except Exception as e:
        print("⚠ 内置版本记录生成失败：", str(e)[:160])

    # 校验：匿名读清单 + 匿名下载附件头
    time.sleep(2)
    chk = api(f"/repos/{OWNER}/{REPO}/contents/update/latest.json?ref=master".replace("&ref", "?ref"), "")
    try:
        m = json.loads(base64.b64decode(chk["content"]).decode())
        print(f"✔ 匿名可读清单：v{m['version']}  {m['files']['windows']['url']}")
    except Exception as e:
        print("⚠ 清单回读失败（可能仓库未公开）：", str(chk)[:160], e)
    try:
        req = urllib.request.Request(exe_url, headers={"User-Agent": "InkNote-Release/1.0"})
        with urllib.request.urlopen(req, timeout=60) as r:
            print(f"✔ 附件可下载：{r.status}  {r.headers.get('Content-Length')} 字节")
    except Exception as e:
        print("⚠ 附件回读失败：", str(e)[:160])
    return 0


if __name__ == "__main__":
    sys.exit(main())
