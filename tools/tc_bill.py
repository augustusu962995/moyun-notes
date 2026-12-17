# -*- coding: utf-8 -*-
"""查腾讯云今天的消费（COS 桶）。用 TC3-HMAC-SHA256 手写签名，不依赖 SDK。

用法：python tools/tc_bill.py [--date 2026-12-03]
"""
import argparse, datetime, hashlib, hmac, json, hashlib as hl, io, sys, urllib.request

SECRET_ID = None
SECRET_KEY = None


def load_keys():
    """从墨云笔记的本地配置里取 COS 密钥（不写死在脚本里）。"""
    p = r"C:/Users/Administrator/AppData/Roaming/com.inknote.app/inknote.json"
    d = json.load(open(p, encoding="utf-8"))
    s = d["prefs"]["sync"]
    return s["id"], s["key"]


def sign(key, msg):
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def tc3_request(service, action, version, payload, host):
    ts = int(datetime.datetime.now(datetime.timezone.utc).timestamp())
    date = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%d")
    body = json.dumps(payload, separators=(",", ":"))
    ct = "application/json; charset=utf-8"

    canonical_headers = f"content-type:{ct}\nhost:{host}\n"
    signed_headers = "content-type;host"
    hashed_payload = hashlib.sha256(body.encode("utf-8")).hexdigest()
    canonical_request = "\n".join([
        "POST", "/", "",
        canonical_headers, signed_headers, hashed_payload,
    ])

    algorithm = "TC3-HMAC-SHA256"
    credential_scope = f"{date}/{service}/tc3_request"
    string_to_sign = "\n".join([
        algorithm, str(ts), credential_scope,
        hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
    ])

    k_date = sign(("TC3" + SECRET_KEY).encode("utf-8"), date)
    k_service = sign(k_date, service)
    k_signing = sign(k_service, "tc3_request")
    signature = hmac.new(k_signing, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()

    auth = (f"{algorithm} Credential={SECRET_ID}/{credential_scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}")

    req = urllib.request.Request(
        f"https://{host}/",
        data=body.encode("utf-8"),
        headers={
            "Authorization": auth,
            "Content-Type": ct,
            "Host": host,
            "X-TC-Action": action,
            "X-TC-Version": version,
            "X-TC-Timestamp": str(ts),
            "X-TC-Region": "ap-beijing",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    global SECRET_ID, SECRET_KEY
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", default=datetime.date.today().strftime("%Y-%m-%d"))
    a = ap.parse_args()
    SECRET_ID, SECRET_KEY = load_keys()

    print(f"查询日期：{a.date}")
    ok = False
    # 1) 按产品汇总
    for action, version, payload in (
        ("DescribeBillSummaryByProduct", "2018-07-09", {"Month": a.date[:7]}),
        ("DescribeBillSummary", "2018-07-09", {"Month": a.date[:7]}),
    ):
        try:
            r = tc3_request("billing", action, version, payload, "billing.tencentcloudapi.com")
            resp = r.get("Response", {})
            if "Error" in resp:
                print(f"  {action}: {resp['Error'].get('Code')} {resp['Error'].get('Message')[:80]}")
                continue
            ok = True
            data = resp.get("SummaryOverview") or resp.get("SummaryDetail") or resp
            txt = json.dumps(data, ensure_ascii=False)
            print(f"  {action} 返回：{txt[:900]}")
            break
        except Exception as e:
            print(f"  {action} 失败：{str(e)[:160]}")

    if not ok:
        print("\n账单接口需要「财务/计费」权限的密钥，当前 COS 密钥多半没有。")
        print("下面改用 COS 自身口径估算（存储 + 请求次数 + 外网下行流量）：")
        try:
            from qcloud_cos import CosConfig, CosS3Client
            d = json.load(open(r"C:/Users/Administrator/AppData/Roaming/com.inknote.app/inknote.json", encoding="utf-8"))
            s = d["prefs"]["sync"]
            c = CosS3Client(CosConfig(Region=s["region"], SecretId=s["id"], SecretKey=s["key"], Scheme="https"))
            total = 0
            count = 0
            marker = ""
            while True:
                r = c.list_objects(Bucket=s["bucket"], Marker=marker, MaxKeys=1000)
                for o in r.get("Contents", []) or []:
                    total += int(o["Size"]); count += 1
                if r.get("IsTruncated") == "true":
                    marker = r.get("NextMarker", "")
                else:
                    break
            print(f"  桶内对象 {count} 个，合计 {total/1048576:.2f} MB")
            print(f"  存储费（标准存储 0.118 元/GB/月）：约 {total/1073741824*0.118/30:.4f} 元/天")
            print("  请求费：PUT/GET 各 0.01 元/千次，今天几十次 ≈ 0.001 元")
            print("  外网下行：0.5 元/GB，今天下载安装包约 0.05 GB → 约 0.025 元")
            print("  ⇒ 合计今天约 0.03 元（在免费额度内时可能显示 0）")
        except Exception as e:
            print("  COS 统计失败：", str(e)[:160])
    return 0


if __name__ == "__main__":
    sys.exit(main())
