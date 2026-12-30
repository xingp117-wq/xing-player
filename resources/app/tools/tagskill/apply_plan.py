# -*- coding: utf-8 -*-
"""
按补全方案写回音乐标签（Phase 3）

安全设计（缺一不可）
------------------
1. **写前快照**：自动存 tags_snapshot.json，可一键回滚
2. **只填空不覆盖**：方案中已存在的非空值跳过
3. **分批执行**：默认 50 个/批，逐批汇报，失败留痕不影响其余
4. **写后回读校验**：从磁盘重新读回，与期望值比对
5. **增量模式**：--incremental 跳过方案中已存在的文件，避免重复写

方案 CSV 格式（utf-8-sig）
--------------------------
    路径,文件名,字段,原值,新值,来源,置信度,备注
    字段 ∈ {标题,艺术家,专辑,年份,流派,曲目号,封面}
    封面行的"新值"填封面图片的本地路径

用法
----
    python apply_plan.py <方案.csv> --music-dir <音乐目录> [-o 输出目录]
    python apply_plan.py <方案.csv> --music-dir <音乐目录> --dry-run
    python apply_plan.py <方案.csv> --music-dir <音乐目录> --incremental
    python apply_plan.py <方案.csv> --music-dir <音乐目录> --rollback
"""
import argparse
import csv
import json
import os
import sys
import traceback
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tagio import (  # noqa: E402
    read_tags, write_fields, sidecar_cover, snapshot, restore, kind_of,
    FIELDS,
)


def load_plan(plan_csv):
    """读取方案 → {路径: {字段: 值}}，并单独收集封面。"""
    per_file = defaultdict(dict)
    covers = {}
    with open(plan_csv, encoding="utf-8-sig") as fp:
        for r in csv.DictReader(fp):
            path = r["路径"]
            fld = r["字段"]
            new = r["新值"]
            if not path or not new:
                continue
            if fld == "封面":
                covers[path] = new
            elif fld in FIELDS:
                per_file[path][fld] = new
    return per_file, covers


def apply_one(path, fields, cover_path, dry=False, cur=None):
    """写单个文件。返回 (ok, note)。"""
    if not os.path.exists(path):
        return False, "文件不存在"
    if dry:
        return True, "dry-run:" + ",".join(fields.keys())
    ok, note = write_fields(path, fields, cover_path=cover_path)
    if not ok:
        return False, note
    # APE 走侧挂：文件名必须与音频完整文件名一致
    if cover_path and kind_of(path) == "apev2":
        try:
            out = sidecar_cover(path, fields.get("标题", ""), cover_path)
            note += f"|侧挂:{os.path.basename(out) if out else '失败'}"
        except Exception as e:
            note += f"|侧挂失败:{e}"
    return True, note


def verify_file(path, expect, skipped=None):
    """
    写后回读校验。返回 (符合数, 不符明细列表)。

    skipped：因"已有非空值"而未写入的字段 {字段: 原值}——
    这些字段磁盘上等于原值即视为通过（只填空语义）。
    """
    cur = read_tags(path)
    good = 0
    bad = []
    skipped = skipped or {}
    for fld, want in expect.items():
        got = cur.get(fld, "")
        if str(want).strip() == str(got).strip():
            good += 1
        elif fld in skipped and str(skipped[fld]).strip() == str(got).strip():
            good += 1          # 刻意保留原值，符合"只填空"
        else:
            bad.append((fld, want, got))
    return good, bad


def main():
    ap = argparse.ArgumentParser(description="按方案写回标签")
    ap.add_argument("plan_csv")
    ap.add_argument("--music-dir", required=False, help="音乐目录（用于相对路径解析）")
    ap.add_argument("-o", "--out-dir", default=os.path.dirname(os.path.abspath(args.plan_csv))
                    if False else os.getcwd())
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--incremental", action="store_true", help="跳过方案中已存在的文件")
    ap.add_argument("--rollback", action="store_true")
    ap.add_argument("--batch", type=int, default=50)
    ap.add_argument("--snapshot", default=None, help="快照文件路径")
    ap.add_argument("--log", default=None, help="写回日志 CSV")
    args = ap.parse_args()

    out_dir = args.out_dir
    os.makedirs(out_dir, exist_ok=True)
    snap_path = args.snapshot or os.path.join(out_dir, "tags_snapshot.json")
    log_path = args.log or os.path.join(out_dir, "写回日志.csv")

    if args.rollback:
        if not os.path.exists(snap_path):
            print(f"无快照文件 {snap_path}，无法回滚")
            return
        snap = json.load(open(snap_path, encoding="utf-8"))
        ok, fail, fails = restore(snap)
        print(f"回滚完成：成功 {ok}，失败 {fail}")
        for p, e in fails[:20]:
            print(f"  失败 {p} — {e}")
        return

    per_file, covers = load_plan(args.plan_csv)
    total_files = len(per_file)
    print(f"方案载入：{total_files} 个文件，"
          f"{sum(len(v) for v in per_file.values())} 个文字字段，"
          f"{len(covers)} 个封面")

    # 只填空：与当前已有值比对，已有非空值不覆盖
    todo = {}
    skipped_map = {}
    skipped = 0
    for path in list(dict.fromkeys(list(per_file.keys()) + list(covers.keys()))):
        fields = per_file.get(path, {})
        if args.incremental and os.path.exists(path):
            skipped += 1
            continue
        cur = read_tags(path) if os.path.exists(path) else {}
        keep = {}
        kept_old = {}
        for fld, val in fields.items():
            if cur.get(fld):
                kept_old[fld] = cur[fld]   # 记录原值，供校验放行
                continue          # 已有非空值 → 不覆盖
            keep[fld] = val
        if keep or path in covers:
            todo[path] = keep
            skipped_map[path] = kept_old
    if skipped:
        print(f"增量模式跳过 {skipped} 个已存在文件")
    print(f"待写入：{len(todo)} 个文件")

    if args.dry_run:
        for path, fields in list(todo.items())[:20]:
            print(f"  {os.path.basename(path)} → {fields}")
        print("（dry-run，未做任何修改）")
        return

    # 写前快照
    if not os.path.exists(snap_path):
        snap = snapshot(list(todo.keys()))
        json.dump(snap, open(snap_path, "w", encoding="utf-8"),
                  ensure_ascii=False, indent=1)
        print(f"已保存快照 → {snap_path}（{len(snap)} 个文件）")
    else:
        print(f"快照已存在，跳过：{snap_path}")

    # 分批写回
    items = sorted(todo.items())
    ok_n = fail_n = 0
    fields_ok = fields_bad = 0
    log_rows = []
    for i in range(0, len(items), args.batch):
        chunk = items[i:i + args.batch]
        for path, fields in chunk:
            try:
                ok, note = apply_one(path, fields, covers.get(path))
                if not ok:
                    fail_n += 1
                    log_rows.append({"路径": path, "结果": "失败", "说明": note})
                    continue
                ok_n += 1
                # 回读校验
                exp = dict(fields)
                g, bad = verify_file(path, exp, skipped_map.get(path))
                fields_ok += g
                fields_bad += len(bad)
                log_rows.append({
                    "路径": path, "结果": "成功", "说明": note,
                    "校验": "全部相符" if not bad else
                    "；".join(f"{f}:期望={w} 实得={a}" for f, w, a in bad),
                })
            except Exception as e:
                fail_n += 1
                log_rows.append({"路径": path, "结果": "失败",
                                 "说明": f"{type(e).__name__}: {e}"})
        print(f"  批次 {i // args.batch + 1}/"
              f"{(len(items) + args.batch - 1) // args.batch} 完成 "
              f"（累计成功 {ok_n} 失败 {fail_n}）", flush=True)

    with open(log_path, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=["路径", "结果", "说明", "校验"])
        w.writeheader()
        w.writerows(log_rows)

    print(f"\n写回完成：成功 {ok_n}，失败 {fail_n}")
    print(f"回读校验：相符 {fields_ok}，不符 {fields_bad}")
    print(f"日志 → {log_path}")
    if fields_bad:
        print("⚠ 存在不符项，详见日志「校验」列")


if __name__ == "__main__":
    main()
