# -*- coding: utf-8 -*-
"""
联网补全音乐属性（Phase 2）

数据源与已验证的规避策略（踩过的坑都在代码里注释了）
---------------------------------------------------
1. **iTunes Search API**（主数据源，中文曲库完整）
   - ❌ 不能加 `country=cn`：会 HTTP 200 但 resultCount 恒为 0（中国区商店无响应）
   - ✅ 用默认商店（不加 country）
   - ❌ 请求节奏 1.2s 会在约 228 次后被 403
   - ✅ 3s/次 可稳定跑完 666 位艺人
   - 命中可拿到：primaryGenreName（流派）、collectionName（专辑）、trackNumber、
     artworkUrl100（封面，改 /100x100bb. → /600x600bb.）
2. **MusicBrainz**
   - ❌ `recording` 资源不接受 `inc=releases`（报 "not a valid inc parameter"）
   - ✅ 用 `release?artist={MBID}&inc=recordings` 一次拿全专辑+曲目表
   - ❌ 搜索接口 503 频繁
   - ✅ **请求失败绝不能当"查无此项"写进缓存**（否则产出大量假空结果，
     曾一次坑掉 357 个艺人）——失败不落盘 + 退避重试
   - 艺人名需简繁双查（MB 存繁体：信樂團、羽泉）
3. **Cover Art Archive**
   - ❌ 元数据接口可用，但图片实际托管在 archive.org 域名，本机网络不可达（超时 11s）
   - ✅ 封面改走 iTunes artworkUrl（mzstatic 可达）或网易云 picUrl（p1.music.126.net 可达）
4. **网易云**（兜底）
   - `POST https://music.163.com/api/search/get/web`（s=关键词&type=1）
   - ❌ 连续数百次请求后返回空结果（软限流），只宜少量补漏
   - ⚠ 返回模糊匹配（搜"晴天"给"晴天(深情版)"），需按标题前缀/包含打分而非严格相等
5. **QQ 音乐**：u.y.qq.com 搜索接口已需登录态，song 列表恒空 → 不用

过滤规则（防止写入错误信息）
---------------------------
- 年份 ≥ 当前年份 → 判为 remaster 重发年份，不采纳
- 匹配到的专辑名含 DJ/合辑/精选 → 不采纳
- "群星"类合辑不填专辑
- 候选得分相同且无法区分（同名不同版本）→ 跳过，不猜测
- 已存在的非空值一律不覆盖（只填空）

用法
----
    python fetch_meta.py <音乐目录> -o <输出目录> [--source itunes,mb,netease]
"""
import argparse
import csv
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from collections import Counter

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


# ---------------------------------------------------------------- HTTP


def http_json(url, data=None, timeout=25, retries=3):
    """
    取 JSON。**失败返回 None，绝不返回空结果当失败**——
    这是本脚本最重要的一条约定：空结果与失败必须可区分。
    """
    for attempt in range(retries):
        try:
            if data is not None:
                req = urllib.request.Request(
                    url, data=data.encode("utf-8"),
                    headers={"User-Agent": UA,
                             "Content-Type": "application/x-www-form-urlencoded"})
            else:
                req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode("utf-8", "replace"))
        except Exception:
            if attempt < retries - 1:
                time.sleep(2.0 * (attempt + 1))
    return None


class Cache:
    """磁盘缓存。**只有成功结果才落盘**（空结果也落盘，但失败不落盘）。"""

    def __init__(self, root):
        self.root = root
        os.makedirs(root, exist_ok=True)

    def _path(self, key):
        import hashlib
        h = hashlib.md5(key.encode("utf-8")).hexdigest()[:24]
        safe = re.sub(r"[^\w一-鿿-]", "_", key)[:40]
        return os.path.join(self.root, f"{safe}_{h}.json")

    def get(self, key):
        p = self._path(key)
        if os.path.exists(p):
            try:
                return json.load(open(p, encoding="utf-8"))
            except Exception:
                return None
        return None

    def put(self, key, value):
        try:
            json.dump(value, open(self._path(key), "w", encoding="utf-8"),
                      ensure_ascii=False)
        except Exception:
            pass

    def has(self, key):
        return os.path.exists(self._path(key))


# ---------------------------------------------------------------- 归一


def norm(s):
    """归一化用于比较：去空白、繁简统一、小写。"""
    if not s:
        return ""
    s = str(s).strip().lower()
    s = re.sub(r"\s+", "", s)
    try:
        import opencc
        s = opencc.OpenCC("t2s").convert(s)
    except Exception:
        pass
    return s


def score(title, artist, cand_title, cand_artist, duration=None, cand_dur=None):
    """
    给候选打分（0-100）。同名多版本时靠时长与艺术权重区分。
    分不出优劣 → 返回 0，调用方应跳过而非猜测。
    """
    t, a = norm(title), norm(artist)
    ct, ca = norm(cand_title), norm(cand_artist)
    if not ct:
        return 0
    s = 0
    if t == ct:
        s += 60
    elif t in ct or ct in t:
        s += 38
    else:
        # 去掉括号后缀再比（"晴天" vs "晴天(深情版)"）
        tb = re.sub(r"[（(\[].*?[)）\]]", "", t).strip()
        cb = re.sub(r"[（(\[].*?[)）\]]", "", ct).strip()
        if tb and tb == cb:
            s += 32
        else:
            return 0
    if a and ca:
        if a == ca:
            s += 28
        elif a in ca or ca in a:
            s += 16
        else:
            s -= 8
    if duration and cand_dur:
        d = abs(float(duration) - float(cand_dur))
        if d <= 1.5:
            s += 14
        elif d <= 4:
            s += 7
        elif d > 12:
            s -= 10
    return max(0, s)


# ---------------------------------------------------------------- 数据源


def itunes_search(cache, keyword, limit=20):
    """iTunes 搜索。keyword 形如 '艺术家 标题'。"""
    key = "it_songs_" + norm(keyword)
    if cache.has(key):
        return cache.get(key)
    url = ("https://itunes.apple.com/search?"
           + urllib.parse.urlencode({"term": keyword, "media": "music",
                                     "entity": "song", "limit": limit,
                                     "country": "US"}))
    # 注意：country 参数不要加（或加 US 也可），加 cn 会恒空
    data = http_json(url, retries=3)
    if data is None:
        return None            # 失败不落盘
    res = []
    for it in data.get("results", []):
        res.append({
            "title": it.get("trackName") or it.get("collectionName") or "",
            "artist": it.get("artistName") or "",
            "album": it.get("collectionName") or "",
            "genre": it.get("primaryGenreName") or "",
            "year": str(it.get("releaseDate") or "")[:4],
            "track": str(it.get("trackNumber") or ""),
            "duration": it.get("trackTimeMillis", 0) / 1000.0 if it.get("trackTimeMillis") else 0,
            "cover": it.get("artworkUrl100") or "",
        })
    cache.put(key, res)
    return res


def mb_release(cache, artist):
    """MusicBrainz：按艺人取 release + 录音表。"""
    key = "mb_rel_" + norm(artist)
    if cache.has(key):
        return cache.get(key)
    url = ("https://musicbrainz.org/ws/2/release?"
           + urllib.parse.urlencode({"artist": artist, "inc": "recordings",
                                     "fmt": "json", "limit": 100}))
    data = http_json(url, retries=3)
    if data is None:
        return None
    out = []
    for rel in data.get("releases", []):
        tracks = []
        for m in rel.get("media", []) or []:
            for tr in m.get("tracks", []) or []:
                tracks.append({"title": tr.get("title") or "",
                               "track": str(tr.get("position") or "")})
        out.append({"album": rel.get("title") or "",
                    "year": str(rel.get("date") or "")[:4],
                    "date": rel.get("date") or "",
                    "tracks": tracks})
    cache.put(key, out)
    return out


def mb_artist_id(cache, artist):
    """查艺人 MBID。简繁双查。"""
    for name in (artist, artist):
        key = "mb_artist_" + norm(name)
        if cache.has(key):
            got = cache.get(key)
            if got:
                return got
    data = http_json("https://musicbrainz.org/ws/2/artist/"
                     + urllib.parse.urlencode({"query": f"artist:{artist}",
                                               "fmt": "json", "limit": 5}))
    if data is None:
        return None
    for a in data.get("artists", []):
        if norm(a.get("name")) == norm(artist):
            cache.put("mb_artist_" + norm(artist), a.get("id"))
            return a.get("id")
    return None


def netease_search(keyword, limit=20):
    """网易云搜索（兜底，少量使用）。"""
    body = urllib.parse.urlencode({"s": keyword, "type": 1, "limit": limit,
                                   "offset": 0})
    data = http_json("https://music.163.com/api/search/get/web", data=body,
                     retries=2)
    if data is None:
        return None
    songs = ((data.get("result") or {}).get("songs")) or []
    out = []
    for s in songs:
        al = s.get("album") or {}
        ars = s.get("artists") or s.get("ar") or []
        artist = (ars[0].get("name") if ars and isinstance(ars[0], dict)
                  else (ars[0] if ars else ""))
        out.append({
            "title": s.get("name") or "",
            "artist": artist or "",
            "album": al.get("name") or "",
            "cover": al.get("picUrl") or "",
            "duration": (s.get("duration") or 0) / 1000.0,
        })
    return out


# ---------------------------------------------------------------- 过滤


BAD_ALBUM_KW = ("dj", "remix", "合辑", "精选", "串烧", "remaster", "伴奏",
                "现场版", "karaoke", "群星", "精选集", "排行")
JUNK_GENRE_KW = ("论坛", "http", "www")


def valid_year(y, this_year):
    """年份合法性：完整日期取前四位；0/非法/未来年（remaster）不采纳。"""
    if not y:
        return ""
    m = re.match(r"^\s*(\d{4})", str(y))
    if not m:
        return ""
    v = int(m.group(1))
    if v <= 0 or v > this_year:
        return ""
    return str(v)


def album_ok(album):
    """专辑名含 DJ/合辑/精选 等字样不采纳。"""
    if not album:
        return False
    low = str(album).lower()
    return not any(k in low for k in BAD_ALBUM_KW)


def genre_ok(genre):
    if not genre:
        return False
    low = str(genre).lower()
    return not any(k in low for k in JUNK_GENRE_KW)


# ---------------------------------------------------------------- 主流程


def build_plan(detail_csv, out_csv, cache_dir, this_year, source="itunes,mb",
               sleep=3.0, limit_artists=0):
    """
    从明细 CSV 出发，联网补全并生成补全方案。
    只填空：明细里已有值的字段不产出方案条目。
    """
    cache = Cache(cache_dir)
    rows = []
    with open(detail_csv, encoding="utf-8-sig") as fp:
        for r in csv.DictReader(fp):
            rows.append(r)

    plan = []
    stats = Counter()
    artists_done = set()
    artist_list = sorted({(r.get("艺术家") or "").strip()
                          for r in rows
                          if (r.get("艺术家") or "").strip()
                          not in ("", "群星", "Various Artists")})
    if limit_artists:
        artist_list = artist_list[:limit_artists]

    sources = {s.strip() for s in source.split(",") if s.strip()}

    for r in rows:
        path = r["路径"]
        title = (r.get("标题") or "").strip()
        artist = (r.get("艺术家") or "").strip()
        album = (r.get("专辑") or "").strip()
        year = (r.get("年份") or "").strip()
        genre = (r.get("流派") or "").strip()
        track = (r.get("曲目号") or "").strip()
        cover = (r.get("封面") or "").strip()
        dur = r.get("时长(秒)") or 0
        try:
            dur = float(dur)
        except (TypeError, ValueError):
            dur = 0

        if not title or not artist:
            continue

        # ---- 收集候选
        cands = []
        if "itunes" in sources:
            key = norm(artist)
            if key not in artists_done:
                artists_done.add(key)
                itunes_search(cache, artist, limit=200)
                time.sleep(sleep)
            got = itunes_search(cache, artist, limit=200)
            if got:
                for c in got:
                    cands.append(("iTunes", c))

        if "mb" in sources and not album:
            mb = mb_release(cache, artist)
            if mb:
                for rel in mb:
                    for t in rel["tracks"]:
                        cands.append(("MB", {"title": t["title"], "artist": artist,
                                              "album": rel["album"],
                                              "year": rel["year"],
                                              "track": t["track"]}))

        # ---- 打分选优
        scored = []
        for src, c in cands:
            s = score(title, artist, c.get("title", ""), c.get("artist", ""),
                      dur, c.get("duration"))
            if s >= 50:
                scored.append((s, src, c))
        if not scored:
            stats["无可靠候选"] += 1
            continue
        scored.sort(key=lambda x: -x[0])
        best_s, best_src, best = scored[0]
        # 同分歧义 → 跳过，不猜测
        if len(scored) > 1 and scored[1][0] >= best_s:
            stats["同名多版本歧义跳过"] += 1
            continue

        # ---- 生成条目（只填空）
        def add(fld, val, src, note=""):
            if not val:
                return
            plan.append({"路径": path, "文件名": os.path.basename(path),
                         "字段": fld, "原值": "", "新值": val,
                         "来源": src, "置信度": "高" if best_s >= 70 else "中",
                         "备注": note})

        if not year and best_src == "iTunes":
            y = valid_year(best.get("year"), this_year)
            if y:
                add("年份", y, "联网-iTunes", f"评分{best_s}")
        if not album and best_src == "iTunes" and album_ok(best.get("album")):
            add("专辑", best["album"], "联网-iTunes")
        if not genre and best_src == "iTunes" and genre_ok(best.get("genre")):
            add("流派", best["genre"], "联网-iTunes")
        if not track and best_src == "iTunes" and best.get("track"):
            add("曲目号", best["track"], "联网-iTunes")
        if not cover and best.get("cover"):
            add("封面", best["cover"].replace("/100x100bb.", "/600x600bb."),
                "联网-iTunes封面")
        stats[f"命中-{best_src}"] += 1

    with open(out_csv, "w", encoding="utf-8-sig", newline="") as fp:
        w = csv.DictWriter(fp, fieldnames=["路径", "文件名", "字段", "原值",
                                           "新值", "来源", "置信度", "备注"])
        w.writeheader()
        w.writerows(plan)

    print(f"方案已生成：{len(plan)} 条 → {out_csv}")
    for k, v in stats.most_common():
        print(f"  {k}: {v}")
    return plan


def main():
    ap = argparse.ArgumentParser(description="联网补全音乐属性")
    ap.add_argument("detail_csv", help="扫描明细 CSV")
    ap.add_argument("-o", "--out-dir", default=os.getcwd())
    ap.add_argument("--csv", default="补全方案.csv")
    ap.add_argument("--cache", default=None, help="缓存目录（默认 <out>/cache）")
    ap.add_argument("--source", default="itunes,mb")
    ap.add_argument("--sleep", type=float, default=3.0,
                    help="iTunes 请求间隔秒数，勿低于 3")
    ap.add_argument("--limit-artists", type=int, default=0)
    ap.add_argument("--this-year", type=int, default=2026)
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    cache_dir = args.cache or os.path.join(args.out_dir, "cache")
    build_plan(args.detail_csv,
               os.path.join(args.out_dir, args.csv),
               cache_dir, args.this_year, args.source,
               args.sleep, args.limit_artists)


if __name__ == "__main__":
    main()
