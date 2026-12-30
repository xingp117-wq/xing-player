# -*- coding: utf-8 -*-
"""
音乐库属性只读扫描（Phase 1）

只读取、绝不修改任何文件。输出逐文件明细 CSV。

用法
----
    python scan_tags.py <音乐目录> [-o 输出目录] [--csv 明细.csv] [--md 报告.md]

说明
----
- 优先用 mutagen 读标签（它按真实容器解析，跨格式行为一致）；
  ffprobe 作为补充/兜底（DSDIFF 内嵌 ID3 时 ffprobe 读不到）。
- DFF 必须用 mutagen 的 DSDIFF 解析器，ffprobe 会误报。
- FLAC 的 tracknumber 值本身可能是 "9/17"，比较时不要 split 截断。
"""
import argparse
import csv
import json
import os
import re
import subprocess
import sys
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tagio import read_tags, has_picture  # noqa: E402

AUDIO_EXT = {".mp3", ".flac", ".ape", ".wav", ".m4a", ".dff", ".dsf", ".mp4", ".aiff", ".aif"}

# 文件名解析：去序号前缀，按 - / – / — 拆"艺术家 - 标题"
LEAD_NUM = re.compile(r"^\s*\d{1,3}\s*[\.、_\-\s]\s*")
DASHES = "-–—−"


def find_ffprobe():
    """优先用 PATH 中的 ffprobe；找不到则返回 'ffprobe'（由调用方兜底）。"""
    import shutil
    found = shutil.which("ffprobe")
    if found:
        return found
    return "ffprobe"


def probe_stream(path, ffprobe):
    """ffprobe 取时长/码率/采样率等容器信息。失败返回空 dict。"""
    try:
        r = subprocess.run(
            [ffprobe, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", path],
            capture_output=True, timeout=180, text=True,
            encoding="utf-8", errors="replace")
        if r.returncode != 0:
            return {}
        data = json.loads(r.stdout)
    except Exception:
        return {}

    fmt = data.get("format", {})
    dur = fmt.get("duration")
    try:
        dur = round(float(dur), 1)
    except (TypeError, ValueError):
        dur = ""
    br = fmt.get("bit_rate")
    try:
        br = round(int(br) / 1000)
    except (TypeError, ValueError):
        br = ""
    sr = ""
    for s in data.get("streams", []):
        if s.get("codec_type") == "audio":
            try:
                sr = int(s.get("sample_rate"))
            except (TypeError, ValueError):
                sr = ""
            break
    return {"时长": dur, "码率": br, "采样率": sr,
            "格式": (fmt.get("format_name") or "").split(",")[0]}


def guess_from_filename(name):
    """从文件名推测标题与艺术家。返回 (标题, 艺术家)。"""
    stem = os.path.splitext(name)[0].strip()
    stem = LEAD_NUM.sub("", stem)
    for d in DASHES:
        if d in stem:
            a, t = stem.split(d, 1)
            return t.strip(), a.strip()
    return stem, ""


def scan_one(path, ffprobe):
    rel = path
    tags = read_tags(path)
    stream = probe_stream(path, ffprobe)
    fname = os.path.basename(path)
    gtitle, gartist = guess_from_filename(fname)

    missing = [f for f in ("标题", "艺术家", "专辑", "年份", "流派", "曲目号")
               if not tags.get(f)]
    if not tags.get("__有封面__"):
        missing.append("封面")

    return {
        "路径": rel,
        "文件名": fname,
        "格式": os.path.splitext(fname)[1].lstrip(".").lower(),
        "时长(秒)": stream.get("时长", ""),
        "码率(kbps)": stream.get("码率", ""),
        "采样率(Hz)": stream.get("采样率", ""),
        "标题": tags.get("标题", ""),
        "艺术家": tags.get("艺术家", ""),
        "专辑": tags.get("专辑", ""),
        "年份": tags.get("年份", ""),
        "流派": tags.get("流派", ""),
        "曲目号": tags.get("曲目号", ""),
        "封面": tags.get("__有封面__", ""),
        "缺失字段": "、".join(missing),
        "文件名推测标题": gtitle,
        "文件名推测艺术家": gartist,
    }


def main():
    ap = argparse.ArgumentParser(description="音乐库属性只读扫描")
    ap.add_argument("music_dir", help="音乐目录")
    ap.add_argument("-o", "--out-dir", default=os.getcwd(), help="输出目录")
    ap.add_argument("--csv", default="音乐库属性明细.csv")
    ap.add_argument("--md", default="音乐库属性扫描报告.md")
    ap.add_argument("--workers", type=int, default=8)
    args = ap.parse_args()

    music = args.music_dir.rstrip("\\/")
    out_dir = args.out_dir
    os.makedirs(out_dir, exist_ok=True)
    ffprobe = find_ffprobe()

    files = []
    for root, _, names in os.walk(music):
        for n in names:
            if os.path.splitext(n)[1].lower() in AUDIO_EXT:
                files.append(os.path.join(root, n))
    print(f"发现音频文件 {len(files)} 个，开始扫描…", flush=True)

    rows = []
    errs = []
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(scan_one, p, ffprobe): p for p in files}
        done = 0
        for fu in as_completed(futs):
            p = futs[fu]
            try:
                rows.append(fu.result())
            except Exception as e:
                errs.append((p, f"{type(e).__name__}: {e}"))
            done += 1
            if done % 500 == 0:
                print(f"  已扫描 {done}/{len(files)}", flush=True)

    rows.sort(key=lambda r: r["路径"])
    csv_path = os.path.join(out_dir, args.csv)
    cols = ["路径", "文件名", "格式", "时长(秒)", "码率(kbps)", "采样率(Hz)",
            "标题", "艺术家", "专辑", "年份", "流派", "曲目号", "封面",
            "缺失字段", "文件名推测标题", "文件名推测艺术家"]
    with open(csv_path, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=cols)
        w.writeheader()
        w.writerows(rows)

    # 汇总报告
    total = len(rows)
    cnt = Counter()
    for r in rows:
        for f in ("标题", "艺术家", "专辑", "年份", "流派", "曲目号"):
            if r.get(f):
                cnt[f] += 1
    if rows:
        cnt["封面"] = sum(1 for r in rows if r.get("封面"))
    full = sum(1 for r in rows
               if all(r.get(f) for f in ("标题", "艺术家", "专辑", "年份", "流派", "曲目号"))
               and r.get("封面"))

    md_path = os.path.join(out_dir, args.md)
    lines = [f"# 音乐库属性扫描报告（只读）\n",
             f"- 目录：`{music}`",
             f"- 音频文件：{total} 个",
             f"- 解析失败：{len(errs)} 个\n",
             "| 字段 | 已填 | 完整率 |", "|---|---:|---:|"]
    for f in ("标题", "艺术家", "专辑", "年份", "流派", "曲目号", "封面"):
        n = cnt.get(f, 0)
        lines.append(f"| {f} | {n} | {n * 100.0 / total:.1f}% |" if total else f"| {f} | 0 | 0% |")
    lines.append(f"| **七项齐全** | **{full}** | **{full * 100.0 / total:.1f}%** |\n"
                 if total else "")
    if errs:
        lines.append("## 解析失败明细\n")
        for p, e in errs:
            lines.append(f"- `{p}` — {e}")
    with open(md_path, "w", encoding="utf-8") as fp:
        fp.write("\n".join(lines) + "\n")

    print(f"\n完成：{total} 个文件，完整 {full} 个（{full * 100.0 / total:.1f}%）")
    print(f"明细 → {csv_path}")
    print(f"报告 → {md_path}")
    if errs:
        print(f"解析失败 {len(errs)} 个（见报告明细）")


if __name__ == "__main__":
    main()
