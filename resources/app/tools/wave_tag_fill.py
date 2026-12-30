# -*- coding: utf-8 -*-
"""Single-track tag completion bridge for Wave player.

Uses the installed `music-library-tagging` skill scripts with their original
safety guarantees: read-only scan -> online enrichment -> snapshot + fill-only
write-back -> independent read-back verification.

Usage:
    python wave_tag_fill.py <audio_abs> <skill_scripts_dir> <cache_dir> <library_dir> [index_json]

Prints a single JSON object to stdout; all diagnostic output from child scripts
is captured and suppressed unless an error occurs.
"""
import csv
import datetime
import json
import os
import re
import subprocess
import sys
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

# 双击 Wave 时没有 PYTHONIOENCODING，这里再兜一层 UTF-8，避免中文提示乱码
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")


def run(cmd, timeout=180):
    # 子进程也固定 UTF-8，否则双击启动时 verify_plan 的「不符 0」会变乱码导致误判
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1")
    return subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8",
        errors="replace", timeout=timeout, env=env,
    )


def same_path(a, b):
    return os.path.normcase(os.path.normpath(a)) == os.path.normcase(os.path.normpath(b))


def safe_stem(name):
    return re.sub(r"[^\w\u4e00-\u9fff-]", "_", name)[:80] or "song"


def download_cover(url, dest):
    """把在线封面 URL 下载为本地图片；技能写回只接受本地文件路径。"""
    if not url or not str(url).startswith(("http://", "https://")):
        return ""
    try:
        req = urllib.request.Request(str(url), headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=20) as r:
            data = r.read()
        if len(data) < 1024:
            return ""
        with open(dest, "wb") as fp:
            fp.write(data)
        return dest
    except Exception:
        return ""


def extract_embedded_cover(audio, dest):
    """从音频内嵌封面导出为图片文件（兼容 MP3 / FLAC / M4A）。"""
    try:
        from mutagen.id3 import ID3
        for apic in ID3(audio).getall("APIC"):
            if apic.data:
                with open(dest, "wb") as fp:
                    fp.write(apic.data)
                return dest
    except Exception:
        pass
    try:
        from mutagen.flac import FLAC
        pics = FLAC(audio).pictures
        if pics and pics[0].data:
            with open(dest, "wb") as fp:
                fp.write(pics[0].data)
            return dest
    except Exception:
        pass
    try:
        from mutagen.mp4 import MP4
        covr = MP4(audio).get("covr") or []
        if covr and bytes(covr[0]):
            with open(dest, "wb") as fp:
                fp.write(bytes(covr[0]))
            return dest
    except Exception:
        pass
    return ""


def sync_cover_sidecar(audio, library, one_dir):
    """把封面同步成曲库「封面」目录下的 <音频文件名>.jpg，让 Wave 唱片封面联动。

    Wave 的 findCover 只找同名图片文件，不读音频内嵌封面；只填空不覆盖已有封面。
    """
    stem = os.path.splitext(os.path.basename(audio))[0]
    cdir = os.path.join(library, "封面")
    for cext in (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"):
        existing = os.path.join(cdir, stem + cext)
        if os.path.isfile(existing) and os.path.getsize(existing) > 0:
            return existing
    dest = os.path.join(cdir, stem + ".jpg")
    src = os.path.join(one_dir, "cover.jpg")
    if not (os.path.isfile(src) and os.path.getsize(src) > 0):
        src = extract_embedded_cover(audio, os.path.join(one_dir, "cover_extract.jpg"))
    if not src or not os.path.isfile(src):
        return ""
    try:
        os.makedirs(cdir, exist_ok=True)
        with open(src, "rb") as rf, open(dest, "wb") as wf:
            wf.write(rf.read())
        return dest
    except Exception:
        return ""


def artist_tokens(s):
    """提取艺人比较用的词元（兼容中文名与英文艺名）。"""
    return {t.lower() for t in re.findall(r"[A-Za-z]+(?:\.[A-Za-z]+)*\.?|[\u4e00-\u9fff]{2,}", s or "")}


def pick_best(cands, title, artist, dur, fm):
    """从 iTunes/网易云合并候选中选出唯一可信曲目；拿不准返回 (None, 0)。

    两级证据：
      1) 技能自身打分 >= 60 且明显优于其他候选（或同分并列但均为同一首歌的不同收录）；
      2) 标题简繁归一完全一致 + 时长差 <= 2s + 艺人不冲突（覆盖中译英艺名）。
    """
    def norm_title(s):
        """去括号后缀 + 繁简归一，兼容「爱的故事上集」与「愛的故事(上集)」。"""
        return re.sub(r"[（(\[].*?[)）\]]", "", fm.norm(s)).strip()

    all_c = [c for c in (cands or []) if c.get("title")]
    # 时长是硬证据：差超过 5 秒基本是 Live/演唱会/Remix 等不同版本，直接排除
    if dur:
        near = [c for c in all_c
                if not float(c.get("duration") or 0)
                or abs(dur - float(c.get("duration") or 0)) <= 5.0]
        if near:
            all_c = near
    want_title = norm_title(title)
    want = artist_tokens(artist)
    scored = []
    for c in all_c:
        s = fm.score(title, artist, c.get("title", ""), c.get("artist", ""),
                     dur, c.get("duration"))
        cd = abs(dur - float(c.get("duration") or 0)) if dur else 999.0
        if want_title and norm_title(c.get("title", "")) == want_title:
            s = max(s, 60 + (14 if cd <= 1.5 else 0))
        if s >= 60:
            scored.append((s, cd, c))
    scored.sort(key=lambda x: (-x[0], x[1]))
    if scored:
        top = scored[0][0]
        same = [x for x in scored
                if x[0] == top and norm_title(x[2].get("title", "")) == want_title]
        # 同分且都是同一首歌（不同专辑收录）时按时长最接近取，不必强行放弃
        if same and (len(same) == len([x for x in scored if x[0] == top])
                     or top >= scored[1][0] + 5):
            return same[0][2], top
        if len(scored) == 1 or top >= scored[1][0] + 5:
            return scored[0][2], top

    by_title_dur = []
    for c in all_c:
        cd = float(c.get("duration") or 0)
        if not dur or not cd or norm_title(c.get("title", "")) != want_title:
            continue
        delta = abs(dur - cd)
        if delta > 2.0:
            continue
        ca = c.get("artist", "") or ""
        # 候选艺人若含中文，须与目标艺人相关，避免误配其他歌手
        if re.search(r"[\u4e00-\u9fff]", ca) and not (want & artist_tokens(ca)):
            continue
        a_match = 1 if (want & artist_tokens(ca)) else 0
        by_title_dur.append((-a_match, delta, c))
    by_title_dur.sort(key=lambda x: (x[0], x[1]))
    if by_title_dur:
        return by_title_dur[0][2], 50
    return None, 0


def merge_fields(best, cands, title, artist, fm):
    """以最佳候选为主，从「同一首歌」的其他来源候选补齐缺失字段。

    网易云搜索接口只给专辑/封面，iTunes 才有年份/流派/曲目号，
    但中文歌手的 artist 常是英文名（如 Fish Leong / Van Fan），打分会输给网易云。
    在「标题归一一致 + 时长差 <= 2s + 艺人不冲突」的强证据下互补：
      - 年份/流派/封面：同一首歌即可信；
      - 曲目号：必须专辑也一致，避免把不同收录的曲目号写进去。
    """
    def norm_title(s):
        return re.sub(r"[（(\[].*?[)）\]]", "", fm.norm(s)).strip()

    merged = dict(best)
    want_title = norm_title(title)
    want_album = fm.norm(best.get("album") or "")
    best_dur = float(best.get("duration") or 0)
    known_artists = artist_tokens(artist) | artist_tokens(best.get("artist", ""))
    srcs = [best.get("_src") or "联网"]

    def compatible(c, need_album=False):
        if not c:
            return False
        if want_title and norm_title(c.get("title", "")) != want_title:
            return False
        cd = float(c.get("duration") or 0)
        if not cd or not best_dur or abs(cd - best_dur) > 2.0:
            return False
        if need_album and want_album and fm.norm(c.get("album") or "") != want_album:
            return False
        ca = c.get("artist", "") or ""
        # 候选若为中文艺人，须与目标/主候选艺人相关，避免误配其他歌手或翻唱
        if re.search(r"[\u4e00-\u9fff]", ca) and not (artist_tokens(ca) & known_artists):
            return False
        return True

    # iTunes 优先：年份/流派/曲目号/https 封面更全更可靠
    ordered = sorted(cands or [], key=lambda c: 0 if c.get("_src") == "iTunes" else 1)
    for c in ordered:
        if not compatible(c):
            continue
        for fld in ("year", "genre", "cover"):
            if merged.get(fld) or not c.get(fld):
                continue
            merged[fld] = c[fld]
            s = c.get("_src") or ""
            if s and s not in srcs:
                srcs.append(s)
        if not merged.get("track") and compatible(c, need_album=True) and c.get("track"):
            merged["track"] = c["track"]
            s = c.get("_src") or ""
            if s and s not in srcs:
                srcs.append(s)
    merged["_src"] = "+".join(srcs)
    return merged


def main():
    audio = os.path.abspath(sys.argv[1])
    scripts = os.path.abspath(sys.argv[2])
    cache_root = os.path.abspath(sys.argv[3])
    library = os.path.abspath(sys.argv[4])
    py = sys.executable

    if not os.path.isfile(audio):
        print(json.dumps({"ok": False, "reason": "音频文件不存在"}, ensure_ascii=False))
        return
    scan_script = os.path.join(scripts, "scan_tags.py")
    fetch_script = os.path.join(scripts, "fetch_meta.py")
    apply_script = os.path.join(scripts, "apply_plan.py")
    verify_script = os.path.join(scripts, "verify_plan.py")
    for p in (scan_script, fetch_script, apply_script, verify_script):
        if not os.path.isfile(p):
            print(json.dumps({"ok": False, "reason": "未安装「音乐库标签补全与分类整理」技能"}, ensure_ascii=False))
            return

    work = os.path.join(cache_root, safe_stem(os.path.basename(audio)))
    scan_dir = os.path.join(work, "scan")
    one_dir = os.path.join(work, "one")
    apply_dir = os.path.join(one_dir, "apply")
    for d in (work, scan_dir, one_dir, apply_dir):
        os.makedirs(d, exist_ok=True)

    # 1) 只读扫描当前文件所在目录（一般是单个歌手目录，很快）
    folder = os.path.dirname(audio)
    r = run([py, scan_script, folder, "-o", scan_dir], timeout=120)
    if r.returncode != 0:
        print(json.dumps({"ok": False, "reason": "扫描标签失败：" + (r.stderr or r.stdout)[-300:]}, ensure_ascii=False))
        return
    detail_csv = os.path.join(scan_dir, "音乐库属性明细.csv")
    with open(detail_csv, encoding="utf-8-sig", newline="") as fp:
        reader = csv.DictReader(fp)
        fields = list(reader.fieldnames or [])
        rows = list(reader)
    target = next((x for x in rows if same_path(x.get("路径", ""), audio)), None)
    if target is None:
        print(json.dumps({"ok": False, "reason": "未在扫描明细中找到该曲目"}, ensure_ascii=False))
        return

    # 2) 线索优先级：Wave 曲库索引（与界面显示一致）> 磁盘已有标签 > 文件名/目录推测。
    #    技能 scan_tags 按「歌手 - 歌名」拆文件名，而本曲库常见「歌名 - 歌手」，
    #    直接用它的推测会把标题/歌手拆反，所以优先采用 Wave 已解析好的 name/artist。
    hint_title, hint_artist = "", ""
    index_json = sys.argv[5] if len(sys.argv) > 5 else ""
    if index_json and os.path.isfile(index_json):
        try:
            with open(index_json, encoding="utf-8") as fp:
                idx = json.load(fp)
            rel = os.path.relpath(audio, library).replace(os.sep, "/")
            tracks = idx.get("tracks") or {}
            entry = tracks.get(rel) or tracks.get("abs:" + audio) or {}
            if not entry:
                norm = os.path.normcase(os.path.abspath(audio))
                for _k, _v in tracks.items():
                    _ks = str(_k)
                    _abs = _ks[4:] if _ks.startswith("abs:") else os.path.join(library, _ks.replace("/", os.sep))
                    if os.path.normcase(os.path.abspath(_abs)) == norm:
                        entry = _v or {}
                        break
            hint_title = (entry.get("name") or "").strip()
            hint_artist = (entry.get("artist") or "").strip()
        except Exception:
            pass
    if hint_title:
        target["标题"] = hint_title
    elif not (target.get("标题") or "").strip():
        target["标题"] = (target.get("文件名推测标题") or "").strip() or os.path.splitext(os.path.basename(audio))[0]
    if hint_artist:
        target["艺术家"] = hint_artist
    elif not (target.get("艺术家") or "").strip():
        guess = (target.get("文件名推测艺术家") or "").strip()
        if not guess:
            parent = os.path.basename(folder)
            if parent and os.path.normcase(os.path.abspath(folder)) != os.path.normcase(library) and parent not in ("_歌词", "封面"):
                guess = parent
        target["艺术家"] = guess
    if not (target.get("标题") or "").strip():
        print(json.dumps({"ok": False, "reason": "缺少歌名线索，无法联网补全"}, ensure_ascii=False))
        return

    one_detail = os.path.join(one_dir, "detail.csv")
    with open(one_detail, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=fields)
        w.writeheader()
        w.writerow(target)

    # 3) 定向联网补全：iTunes + 网易云双源合并（中文老歌网易云覆盖远好于 iTunes），
    #    复用技能自身的打分与四道过滤规则；无可靠候选时退回技能的整目录管线。
    sys.path.insert(0, scripts)
    from tagio import MFile, has_picture, read_tags  # noqa: E402
    import fetch_meta as fm  # noqa: E402
    this_year = datetime.date.today().year
    dur = 0.0
    try:
        dur = float(target.get("时长(秒)") or 0)
    except (TypeError, ValueError):
        dur = 0.0
    cache = fm.Cache(os.path.join(one_dir, "cache"))
    kw = (target["艺术家"] + " " + target["标题"]).strip()
    cands = []
    for c in (fm.itunes_search(cache, kw, limit=25) or []):
        c["_src"] = "iTunes"
        cands.append(c)
    for c in (fm.netease_search(kw, limit=20) or []):
        c["_src"] = "网易云"
        cands.append(c)
    best, best_s = pick_best(cands, target["标题"], target["艺术家"], dur, fm)
    if best is not None:
        best = merge_fields(best, cands, target["标题"], target["艺术家"], fm)
    plan_rows = []
    if best is not None:
        conf = "高" if best_s >= 70 else "中"
        src = best.get("_src") or "联网"
        def add(fld, val, note=""):
            if not val:
                return
            plan_rows.append({
                "路径": audio, "文件名": os.path.basename(audio), "字段": fld,
                "原值": "", "新值": val, "来源": "联网-" + src, "置信度": conf, "备注": note,
            })
        y = fm.valid_year(best.get("year"), this_year)
        if y:
            add("年份", y, note="评分%d" % best_s)
        if fm.album_ok(best.get("album")):
            add("专辑", best["album"])
        if fm.genre_ok(best.get("genre")):
            add("流派", best["genre"])
        if best.get("track"):
            add("曲目号", best["track"])
        if best.get("cover"):
            cover_file = download_cover(
                best["cover"].replace("/100x100bb.", "/600x600bb."),
                os.path.join(one_dir, "cover.jpg"),
            )
            if cover_file:
                add("封面", cover_file, "联网-" + src + "封面")
    plan_csv = os.path.join(one_dir, "补全方案.csv")
    if not plan_rows:
        r = run([py, fetch_script, one_detail, "-o", one_dir,
                 "--source", "itunes,netease", "--sleep", "0.3",
                 "--this-year", str(this_year)], timeout=180)
        if r.returncode != 0:
            print(json.dumps({"ok": False, "reason": "联网查询失败：" + (r.stderr or r.stdout)[-300:]}, ensure_ascii=False))
            return
        if os.path.isfile(plan_csv):
            with open(plan_csv, encoding="utf-8-sig", newline="") as fp:
                plan_rows = list(csv.DictReader(fp))
        plan_rows = [x for x in plan_rows if same_path(x.get("路径", ""), audio)]
    else:
        with open(plan_csv, "w", encoding="utf-8-sig", newline="") as fp:
            w = csv.DictWriter(fp, fieldnames=["路径", "文件名", "字段", "原值", "新值", "来源", "置信度", "备注"])
            w.writeheader()
            w.writerows(plan_rows)
    # 技能自身生成的封面行「新值」是 URL，写回仅接受本地路径，统一先下载
    for row in plan_rows:
        if row.get("字段") == "封面" and str(row.get("新值", "")).startswith(("http://", "https://")):
            local = download_cover(row["新值"], os.path.join(one_dir, "cover.jpg"))
            row["新值"] = local or ""
    plan_rows = [x for x in plan_rows if not (x.get("字段") == "封面" and not os.path.isfile(x.get("新值", "")))]
    if not plan_rows:
        sidecar = sync_cover_sidecar(audio, library, one_dir)
        cur_tags = read_tags(audio) or {}
        print(json.dumps({
            "ok": True, "count": 0, "filled": [],
            "reason": "标签已齐全，已同步封面显示" if sidecar else "未找到可靠的联网补全条目（按规则留空不猜测）",
            "cover_file": sidecar,
            "tags": {"专辑": cur_tags["专辑"]} if cur_tags.get("专辑") else {},
        }, ensure_ascii=False))
        return

    # 4) 二次确保「只填空」：对照磁盘当前标签剔除已有非空字段
    cur = read_tags(audio) or {}
    def already_filled(fld):
        if fld == "封面":
            return bool(cur.get("__有封面__"))
        return bool((cur.get(fld) or "").strip())
    plan_rows = [x for x in plan_rows if not already_filled(x.get("字段", ""))]
    if not plan_rows:
        sidecar = sync_cover_sidecar(audio, library, one_dir)
        print(json.dumps({
            "ok": True, "count": 0, "filled": [],
            "reason": "标签已齐全，已同步封面显示" if sidecar else "相关字段已有值，按只填空规则未改动",
            "cover_file": sidecar,
            "tags": {"专辑": cur["专辑"]} if cur.get("专辑") else {},
        }, ensure_ascii=False))
        return
    with open(plan_csv, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=list(plan_rows[0].keys()))
        w.writeheader()
        w.writerows(plan_rows)

    # 5) 写前快照 + 写回 + 回读校验
    snap = os.path.join(apply_dir, "tags_snapshot.json")
    if os.path.exists(snap):
        os.remove(snap)
    r = run([py, apply_script, plan_csv, "--music-dir", folder, "-o", apply_dir,
             "--batch", "1", "--snapshot", snap], timeout=180)
    if r.returncode != 0:
        print(json.dumps({"ok": False, "reason": "写回失败：" + (r.stderr or r.stdout)[-300:]}, ensure_ascii=False))
        return
    r2 = run([py, verify_script, plan_csv, "--snapshot", snap], timeout=120)
    try:
        cover_ok = has_picture(MFile(audio))
    except Exception:
        cover_ok = False
    filled = [x["字段"] for x in plan_rows if x["字段"] != "封面" or cover_ok]
    ok_verify = r2.returncode == 0 and "不符 0" in (r2.stdout or "")
    sidecar = sync_cover_sidecar(audio, library, one_dir)
    print(json.dumps({
        "ok": True,
        "count": len(filled),
        "filled": filled,
        "tags": {x["字段"]: x["新值"] for x in plan_rows if x["字段"] != "封面"},
        "cover_file": sidecar,
        "verified": ok_verify,
        "snapshot": snap,
        "source": (plan_rows[0].get("来源") or ""),
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
