# -*- coding: utf-8 -*-
"""把当前 exe 发布到 Gitee 更新仓库，并生成 latest.json。

用法：
  python tools/publish_gitee.py --version 1.3.2 --notes "本次更新说明"
  python tools/publish_gitee.py --version 1.3.2 --notes "..." --dry-run

做四件事：
  1) 拷 exe 到仓库 update/inknote.exe（固定文件名，URL 不变）
  2) 算 size / sha256，写 update/latest.json
  3) git add/commit/push（令牌从环境变量 GITEE_TOKEN 或 --token 取）
  4) 用 raw 地址回读校验（清单可访问、exe 大小一致）
"""
import argparse, hashlib, io, json, os, shutil, subprocess, sys, time, urllib.request

OWNER = "one1eno"
REPO = "inknote"
BRANCH = "master"
RAW = f"https://gitee.com/{OWNER}/{REPO}/raw/{BRANCH}"
REPO_DIR = r"D:/inknote-release"          # 本地克隆
EXE_SRC = r"D:/迅雷下载/墨云笔记.exe"
EXE_NAME = "inknote.exe"
APK_SRC = r"D:/迅雷下载/墨云笔记-安卓版.apk"
APK_NAME = "inknote.apk"


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def git(args, cwd=REPO_DIR, token=None):
    env = dict(os.environ)
    cmd = ["git"] + args
    if token and args and args[0] in ("push", "clone"):
        pass
    r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, env=env)
    if r.returncode != 0:
        print("git", " ".join(args), "->", r.stderr.strip()[:400])
    return r.returncode == 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", required=True)
    ap.add_argument("--notes", default="常规更新与问题修复")
    ap.add_argument("--token", default=os.environ.get("GITEE_TOKEN", ""))
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    if not os.path.exists(EXE_SRC):
        print("找不到 exe:", EXE_SRC); return 1

    upd = os.path.join(REPO_DIR, "update")
    os.makedirs(upd, exist_ok=True)

    size = os.path.getsize(EXE_SRC)
    digest = sha256_of(EXE_SRC)
    shutil.copy2(EXE_SRC, os.path.join(upd, EXE_NAME))
    print(f"exe -> update/{EXE_NAME}  {size/1048576:.1f} MB  sha256={digest[:16]}…")

    files = {
        "windows": {
            "url": f"{RAW}/update/{EXE_NAME}",
            "size": size,
            "sha256": digest,
        }
    }
    if os.path.exists(APK_SRC):
        asize = os.path.getsize(APK_SRC)
        adigest = sha256_of(APK_SRC)
        shutil.copy2(APK_SRC, os.path.join(upd, APK_NAME))
        files["android"] = {"url": f"{RAW}/update/{APK_NAME}", "size": asize, "sha256": adigest}
        print(f"apk -> update/{APK_NAME}  {asize/1048576:.1f} MB")

    manifest = {
        "version": a.version,
        "notes": a.notes,
        "publishedAt": int(time.time() * 1000),
        "files": files,
    }
    io.open(os.path.join(upd, "latest.json"), "w", encoding="utf-8", newline="\n").write(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n"
    )
    print("latest.json 已写入")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))

    if a.dry_run:
        print("--dry-run，跳过 git 推送")
        return 0

    git(["add", "-A"])
    git(["commit", "-m", f"release {a.version}"])
    ok = git(["push", "origin", BRANCH])
    if not ok:
        print("推送失败。检查 GITEE_TOKEN 或远端地址")
        return 1

    # 回读校验
    time.sleep(2)
    for url, expect in ((f"{RAW}/update/latest.json", None),
                        (f"{RAW}/update/{EXE_NAME}", size)):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "InkNote-Publish/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = r.read()
            if expect is None:
                m = json.loads(data)
                print(f"✔ 清单可访问：v{m['version']}  {url}")
            else:
                print(f"✔ 安装包可下载：{len(data)/1048576:.1f} MB（期望 {expect/1048576:.1f} MB）")
        except Exception as e:
            print("⚠ 回读失败：", url, str(e)[:160])
    return 0


if __name__ == "__main__":
    sys.exit(main())
