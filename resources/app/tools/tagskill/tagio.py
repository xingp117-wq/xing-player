# -*- coding: utf-8 -*-
"""
音乐标签读写底层库（多格式统一封装）

本模块把实战中踩过的所有格式坑固化为统一 API，供上层脚本调用。

核心约定
--------
1. 标签键名按格式分派，写入与读取必须一致：
   - ID3（mp3/wav/dsf/dff）: TIT2/TPE1/TALB/TDRC/TCON/TRCK
   - Vorbis（flac）: title/artist/album/date/genre/tracknumber（小写）
   - APEv2（ape）: Title/Artist/Album/Year/Genre/Track（首字母大写）
   - MP4（m4a/mp4）: ©nam/©ART/©alb/©day/©gen + trkn（二进制对）
2. 判断"是不是 ID3"看 f.tags，不看 f：
   MP3/WAV 的 f 是 File 子类，f.tags 才是 ID3 对象。
   写 `isinstance(f, ID3)` 会 100% 判错。
3. ID3 删标签必须 `f.tags.delall("TIT2")` 传字符串键名，
   传类对象 `TIT2` 会报错。
4. 只填空不覆盖：已有非空值一律保留。

用法
----
    from tagio import read_tags, write_fields, has_picture, kind_of
"""
import os
import shutil

from mutagen import File as MFile
from mutagen.id3 import ID3, APIC, TIT2, TPE1, TALB, TDRC, TCON, TRCK
from mutagen.flac import Picture
from mutagen.mp4 import MP4Cover

# ---------------------------------------------------------------- 格式分派

EXT_KIND = {
    ".mp3": "id3", ".wav": "id3", ".dsf": "id3", ".dff": "id3",
    ".flac": "vorbis", ".ape": "apev2",
    ".m4a": "mp4", ".mp4": "mp4",
}

FIELDS = ("标题", "艺术家", "专辑", "年份", "流派", "曲目号")

ID3_KEY = {"标题": "TIT2", "艺术家": "TPE1", "专辑": "TALB",
           "年份": "TDRC", "流派": "TCON", "曲目号": "TRCK"}
VORBIS_KEY = {"标题": "title", "艺术家": "artist", "专辑": "album",
              "年份": "date", "流派": "genre", "曲目号": "tracknumber"}
APEv2_KEY = {"标题": "Title", "艺术家": "Artist", "专辑": "Album",
             "年份": "Year", "流派": "Genre", "曲目号": "Track"}
MP4_KEY = {"标题": "\xa9nam", "艺术家": "\xa9ART", "专辑": "\xa9alb",
           "年份": "\xa9day", "流派": "\xa9gen", "曲目号": "trkn"}

# APE 不支持内嵌封面，只能侧挂
NO_EMBED_COVER = {"apev2"}


def kind_of(path):
    """按扩展名判定标签体系。未知扩展名按 id3 处理（最宽容）。"""
    return EXT_KIND.get(os.path.splitext(path)[1].lower(), "id3")


# ---------------------------------------------------------------- 读取


def _text(v):
    """把 mutagen 的各种帧值统一成字符串。"""
    if hasattr(v, "text"):
        return str(v.text[0]) if v.text else ""
    if isinstance(v, (list, tuple)):
        if not v:
            return ""
        first = v[0]
        # MP4 的 trkn 是 [(曲序, 总数)] 二元组
        if isinstance(first, (list, tuple)):
            return str(first[0]) if first else ""
        return str(first)
    return str(v)


def read_tags(path):
    """读回一个文件的全部标签字段。返回 {中文字段: 值}，缺失为 ""。"""
    out = {f: "" for f in FIELDS}
    out["__有封面__"] = ""
    out["__tracktotal__"] = ""
    try:
        f = MFile(path)
        if f is None or f.tags is None:
            return out
        t = f.tags
        kind = kind_of(path)
        low = {str(k).lower(): v for k, v in t.items()}

        if kind == "id3":
            for fld, key in ID3_KEY.items():
                fr = t.get(key)
                if fr is not None and getattr(fr, "text", None):
                    out[fld] = str(fr.text[0])
        elif kind == "vorbis":
            for fld, key in VORBIS_KEY.items():
                if low.get(key):
                    out[fld] = _text(t[key])
        elif kind == "apev2":
            for fld, key in APEv2_KEY.items():
                if low.get(key.lower()):
                    out[fld] = _text(t[key])
        elif kind == "mp4":
            for fld, key in MP4_KEY.items():
                if fld == "曲目号":
                    if low.get("trkn"):
                        pair = t["trkn"][0]
                        if isinstance(pair, (list, tuple)):
                            out[fld] = str(pair[0])
                            out["__tracktotal__"] = str(pair[1]) if len(pair) > 1 else ""
                    continue
                if low.get(key):
                    out[fld] = _text(t[key])

        out["__有封面__"] = "1" if has_picture(f) else ""
    except Exception:
        pass
    return out


def has_picture(f):
    """判断 mutagen 文件对象是否带封面（内嵌）。"""
    try:
        if f is None or f.tags is None:
            return False
        if isinstance(f.tags, dict) and "covr" in f.tags:
            return True
        for v in f.tags.values():
            if hasattr(v, "mime") and str(v.mime).startswith("image/"):
                return True
        if hasattr(f, "pictures"):
            return len(f.pictures) > 0
    except Exception:
        pass
    return False


# ---------------------------------------------------------------- 写入


def write_fields(path, fields, cover_path=None, dry=False):
    """
    写标签。fields 为 {中文字段: 值}，只写入 fields 里有的键。
    返回 (ok, note)。note 记录实际写入的字段，失败时给原因。
    """
    f = MFile(path)
    if f is None:
        return False, "mutagen 无法识别该文件"
    kind = kind_of(path)
    if f.tags is None:
        try:
            f.add_tags()
        except Exception as e:
            return False, f"add_tags 失败: {e}"

    wrote = []

    try:
        if kind == "id3":
            for fld, val in fields.items():
                key = ID3_KEY.get(fld)
                if not key:
                    continue
                # delall 必须传字符串键名，传类对象会报错
                f.tags.delall(key)
                cls = {"TIT2": TIT2, "TPE1": TPE1, "TALB": TALB,
                       "TDRC": TDRC, "TCON": TCON, "TRCK": TRCK}[key]
                f.tags.add(cls(encoding=3, text=[str(val)]))
                wrote.append(fld)
            if cover_path and os.path.exists(cover_path):
                with open(cover_path, "rb") as fp:
                    data = fp.read()
                f.tags.delall("APIC")
                f.tags.add(APIC(encoding=3, mime="image/jpeg", type=3,
                                desc="Cover", data=data))
                wrote.append("封面")
            if dry:
                return True, "dry-run:" + ",".join(wrote)
            f.save(v2_version=3)
            return True, ",".join(wrote)

        if kind == "vorbis":
            for fld, val in fields.items():
                key = VORBIS_KEY.get(fld)
                if key:
                    f.tags[key] = [str(val)]
                    wrote.append(fld)
            if cover_path and os.path.exists(cover_path):
                pic = Picture()
                pic.type = 3
                pic.mime = "image/jpeg"
                with open(cover_path, "rb") as fp:
                    pic.data = fp.read()
                f.clear_pictures()
                f.add_picture(pic)
                wrote.append("封面")
            if dry:
                return True, "dry-run:" + ",".join(wrote)
            f.save()
            return True, ",".join(wrote)

        if kind == "apev2":
            for fld, val in fields.items():
                key = APEv2_KEY.get(fld)
                if key:
                    f.tags[key] = str(val)
                    wrote.append(fld)
            if dry:
                return True, "dry-run:" + ",".join(wrote)
            f.save()
            note = ",".join(wrote)
            if cover_path and os.path.exists(cover_path):
                note += "|封面走侧挂(APE不支持内嵌)"
            return True, note

        if kind == "mp4":
            for fld, val in fields.items():
                key = MP4_KEY.get(fld)
                if not key:
                    continue
                if fld == "曲目号":
                    s = str(val)
                    if "/" in s:
                        a, b = s.split("/", 1)
                        try:
                            f.tags[key] = [(int(a), int(b))]
                        except ValueError:
                            f.tags[key] = [(int(a), 0)]
                    else:
                        try:
                            f.tags[key] = [(int(s), 0)]
                        except ValueError:
                            f.tags[key] = [(0, 0)]
                else:
                    f.tags[key] = [str(val)]
                wrote.append(fld)
            if cover_path and os.path.exists(cover_path):
                with open(cover_path, "rb") as fp:
                    data = fp.read()
                f.tags["covr"] = [MP4Cover(data, imageformat=MP4Cover.FORMAT_JPEG)]
                wrote.append("封面")
            if dry:
                return True, "dry-run:" + ",".join(wrote)
            f.save()
            return True, ",".join(wrote)
    except Exception as e:
        return False, f"{type(e).__name__}: {e}"

    return False, "未知格式"


def sidecar_cover(path, title, cover_path):
    """
    为不支持内嵌封面的格式（APE）在同目录写侧挂 jpg。

    ⚠ 命名铁律：**必须与音频文件的完整文件名一致**（含扩展名）。
    正确：`张信哲 - 过火.ape.jpg`
    错误：`过火.jpg`（播放器按音频文件名找同名图，找不到就不显示）

    优先用「音频完整文件名」，取不到才退回标题。
    返回实际写入路径，未写入返回 ""。
    """
    if not cover_path or not os.path.exists(cover_path):
        return ""
    # 首选：音频完整文件名（含扩展名）
    base = os.path.basename(path)
    if not base:
        base = (title or "").strip()
    base = "".join(c for c in base if c not in '\\/:*?"<>|').strip() or "cover"
    out = os.path.join(os.path.dirname(path), base + ".jpg")
    i = 1
    while os.path.exists(out) and os.path.getsize(out) > 0:
        i += 1
        out = os.path.join(os.path.dirname(path), f"{base} ({i}).jpg")
    shutil.copyfile(cover_path, out)
    return out


def write_cover_only(path, cover_path):
    """只写封面（内嵌），不碰文字标签。"""
    return write_fields(path, {}, cover_path=cover_path)


# ---------------------------------------------------------------- 快照 / 回滚


def snapshot(paths):
    """采集当前标签，作为回滚基线。返回 {路径: {字段: 值}}。"""
    snap = {}
    for p in paths:
        if os.path.exists(p):
            snap[p] = read_tags(p)
    return snap


def restore(snap):
    """
    按快照回滚。快照里没有的字段会被清空（delall），
    即回到"写回前"的状态。
    返回 (成功数, 失败数, 失败明细列表)。
    """
    ok = fail = 0
    fails = []
    for path, cur in snap.items():
        if not os.path.exists(path):
            fail += 1
            fails.append((path, "文件不存在"))
            continue
        try:
            f = MFile(path)
            if f is None:
                fail += 1
                fails.append((path, "mutagen 无法识别"))
                continue
            if f.tags is None:
                ok += 1
                continue
            kind = kind_of(path)
            if kind == "id3":
                for fld, key in ID3_KEY.items():
                    if fld in cur:
                        cls = {"TIT2": TIT2, "TPE1": TPE1, "TALB": TALB,
                               "TDRC": TDRC, "TCON": TCON, "TRCK": TRCK}[key]
                        f.tags.delall(key)
                        f.tags.add(cls(encoding=3, text=[str(cur[fld])]))
                    else:
                        f.tags.delall(key)
                f.save(v2_version=3)
            elif kind == "vorbis":
                for fld, key in VORBIS_KEY.items():
                    if fld in cur:
                        f.tags[key] = [str(cur[fld])]
                    else:
                        del f.tags[key]
                f.save()
            elif kind == "apev2":
                for fld, key in APEv2_KEY.items():
                    if fld in cur:
                        f.tags[key] = str(cur[fld])
                    else:
                        del f.tags[key]
                f.save()
            elif kind == "mp4":
                for fld, key in MP4_KEY.items():
                    if fld == "曲目号":
                        continue
                    if fld in cur:
                        f.tags[key] = [str(cur[fld])]
                    else:
                        del f.tags[key]
                f.save()
            ok += 1
        except Exception as e:
            fail += 1
            fails.append((path, f"{type(e).__name__}: {e}"))
    return ok, fail, fails
