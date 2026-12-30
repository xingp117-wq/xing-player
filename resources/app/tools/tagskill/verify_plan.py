# -*- coding: utf-8 -*-
"""
写回后独立复核（Phase 4）

**不依赖写回日志**，直接从磁盘回读 mutagen 解析结果，与方案比对。

三个必须避开的复核误报源
------------------------
1. **DSDIFF（DFF）**：ffprobe 读不到内嵌 ID3 → 必须用 mutagen 的 DSDIFF 解析器
2. **FLAC tracknumber**：值本身即含 "9/17"，比较时**不能**做 .split("/") 截断，
   否则全部误判为不符
3. **MP4 trkn**：二进制对 (曲序, 总数)，期望 "9" 与实际 9/17 视为一致

用法
----
    python verify_plan.py <方案.csv> [--full <音乐目录>]
    python verify_plan.py <方案.csv> --full <音乐目录> --sample 400
"""
import argparse
import csv
import json
import os
import random
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tagio import read_tags, kind_of, FIELDS  # noqa: E402


def track_equal(expect, got):
    """曲目号比较：容忍 "9" vs "9/17"、前后空格。"""
    e = str(expect).strip()
    g = str(got).strip()
    if e == g:
        return True
    ep = e.split("/")[0].strip()
    gp = g.split("/")[0].strip()
    return ep == gp and ep != ""


def verify(plan_csv, only_files=None, snapshot=None):
    """
    比对方案与磁盘。返回 (相符, 不符明细, 统计)。

    ⚠ 与写回保持同一语义（"只填空不覆盖"）：
      写回对每个字段的判定是——**写前该字段为空才写入**。
      因此复核时必须知道"写前状态"才能得出正确期望：
        · 有快照（tags_snapshot.json）→ 以快照中的写前值为准：
            写前非空 → 期望磁盘 == 写前值（写回刻意未覆盖）
            写前为空 → 期望磁盘 == 新值
        · 无快照 → 退化为"方案原值非空则接受原值，否则接受新值"
      否则会把"刻意保留的已有值"误报为不符。
    """
    expect = {}
    with open(plan_csv, encoding="utf-8-sig") as fp:
        for r in csv.DictReader(fp):
            if r["字段"] == "封面":
                continue
            expect.setdefault(r["路径"], {})[r["字段"]] = (
                r["新值"], r.get("原值", "") or "")

    # 加载写前快照
    snap = {}
    if snapshot and os.path.exists(snapshot):
        try:
            snap = json.load(open(snapshot, encoding="utf-8"))
        except Exception:
            snap = {}

    ok = 0
    bad = []
    stats = Counter()
    for path, fields in expect.items():
        if only_files is not None and path not in only_files:
            continue
        if not os.path.exists(path):
            bad.append((path, "文件不存在", "", ""))
            stats["文件不存在"] += 1
            continue
        cur = read_tags(path)
        pre = snap.get(path, {}) if snap else {}
        for fld, (want, old) in fields.items():
            got = cur.get(fld, "")
            if snap:
                # 以写前值为准判定期望
                pre_val = pre.get(fld, "")
                if str(pre_val).strip():
                    same = str(pre_val).strip() == str(got).strip()
                else:
                    same = str(want).strip() == str(got).strip()
            else:
                same = str(want).strip() == str(got).strip()
                if not same and old.strip() != "":
                    same = str(old).strip() == str(got).strip()
            if fld == "曲目号":
                # 曲目号特殊：写前已有值时可能被规范化（"9" → "9/17"）
                if not same and snap and str(pre.get(fld, "")).strip():
                    same = track_equal(pre.get(fld, ""), got)
            if same:
                ok += 1
            else:
                bad.append((path, fld, want, got))
                stats[f"不符-{fld}"] += 1
    return ok, bad, stats


def main():
    ap = argparse.ArgumentParser(description="写回复核")
    ap.add_argument("plan_csv")
    ap.add_argument("--snapshot", default=None,
                    help="写前快照 tags_snapshot.json（强烈建议提供，"
                         "据此判定'只填空'语义，避免误报）")
    ap.add_argument("--full", help="全库抽样目录；给了则额外做随机抽样体检")
    ap.add_argument("--sample", type=int, default=400, help="抽样数量")
    ap.add_argument("--out", default=None, help="复核结果输出 CSV")
    args = ap.parse_args()

    snap = args.snapshot
    if snap is None:
        guess = os.path.join(os.path.dirname(os.path.abspath(args.plan_csv)),
                             "tags_snapshot.json")
        if os.path.exists(guess):
            snap = guess
    ok, bad, stats = verify(args.plan_csv, snapshot=snap)
    print(f"方案条目复核：相符 {ok}，不符 {len(bad)}"
          + (f"（依据快照 {os.path.basename(snap)}）" if snap else "（未用快照）"))
    if bad:
        print("\n不符明细：")
        for p, f, w, g in bad[:50]:
            print(f"  {os.path.basename(p)} | {f} | 期望={w} 实得={g}")
        if len(bad) > 50:
            print(f"  …… 另有 {len(bad) - 50} 条")

    if args.full:
        print(f"\n全库随机抽样 {args.sample} 个文件体检…")
        from tagio import EXT_KIND
        files = []
        for root, _, names in os.walk(args.full):
            for n in names:
                if os.path.splitext(n)[1].lower() in EXT_KIND:
                    files.append(os.path.join(root, n))
        random.seed(20261023)
        pick = random.sample(files, min(args.sample, len(files)))
        no_tag = abnormal = 0
        for p in pick:
            cur = read_tags(p)
            if not any(cur.get(f) for f in FIELDS):
                no_tag += 1
            if cur.get("__有封面__"):
                pass
        print(f"  抽样 {len(pick)} 个，无任何标签 {no_tag} 个")

    if args.out:
        with open(args.out, "w", encoding="utf-8-sig", newline="") as fp:
            w = csv.writer(fp)
            w.writerow(["路径", "字段", "期望", "实得"])
            w.writerows(bad)
        print(f"\n不符明细 → {args.out}")


if __name__ == "__main__":
    main()
