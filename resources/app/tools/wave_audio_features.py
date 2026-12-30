# -*- coding: utf-8 -*-
"""Offline audio feature analysis for Wave player (BPM / energy / mood / key).

Uses only numpy + PyAV (already installed in D:/Wave-Offline-ASR/venv), no model
downloads and no network access. Writes a single JSON cache on the same drive as
the player, including three auto-generated smart playlists.

Usage:
    python wave_audio_features.py <library_dir> <index_json> <out_json> [--only <key>]
"""
import argparse
import datetime
import json
import math
import os
import sys

import av
import numpy as np

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

SR = 22050
MAX_SEC = 120
HOP = 512

# Krumhansl-Schmuckler major / minor key profiles (12 pitch classes)
MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def decode_mono(path, sr=SR, max_sec=MAX_SEC):
    """Decode audio to mono float32 via PyAV, capped at max_sec seconds."""
    with av.open(path) as container:
        stream = container.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=sr)
        chunks = []
        total = 0
        limit = int(sr * max_sec)
        for frame in container.decode(stream):
            if frame.pts is not None and frame.time_base is not None:
                if float(frame.pts * frame.time_base) > max_sec:
                    break
            for out in resampler.resample(frame):
                arr = out.to_ndarray().reshape(-1)
                chunks.append(arr)
                total += len(arr)
                if total >= limit:
                    break
            if total >= limit:
                break
        if not chunks:
            return np.zeros(0, dtype=np.float32)
        x = np.concatenate(chunks)[:limit].astype(np.float32) / 32768.0
    return x


def estimate_bpm(x, sr=SR, hop=HOP):
    """Onset-strength autocorrelation in 60..180 BPM, folded to 80..160."""
    if len(x) < sr * 4:
        return 0
    win = 1024
    n = (len(x) - win) // hop
    if n < 64:
        return 0
    frames = np.lib.stride_tricks.sliding_window_view(x, win)[::hop][:n]
    rms = np.sqrt(np.mean(frames * frames, axis=1) + 1e-10)
    # Spectral flux adds percussive onsets that RMS alone misses
    spec = np.abs(np.fft.rfft(frames * np.hanning(win), axis=1))
    flux = np.sum(np.maximum(0.0, np.diff(spec, axis=0)), axis=1)
    onset = np.maximum(0.0, np.diff(rms)) * 3.0
    onset = onset[:len(flux)] + 0.35 * flux / (np.mean(flux) + 1e-8) * np.mean(onset + 1e-8)
    onset = np.maximum(0.0, onset - np.mean(onset))
    if np.sum(onset) <= 1e-8:
        return 0
    ac = np.correlate(onset, onset, mode="full")[len(onset) - 1:]
    fps = sr / hop
    lo = max(2, int(round(fps * 60.0 / 160.0)))
    hi = min(len(ac) - 1, int(round(fps * 60.0 / 60.0)))
    if hi <= lo:
        return 0
    lags = np.arange(lo, hi + 1)
    scores = ac[lo:hi + 1] / (lags ** 0.12)
    peak = int(np.argmax(scores))
    bpm = 60.0 * fps / lags[peak]
    # 倍频折半：快歌常被判成双倍速，若半速落在 70..105 且强度接近则取半速
    half = bpm / 2.0
    half_lag = int(round(fps * 60.0 / half))
    if 75 <= half <= 105 and lo <= half_lag <= hi and scores[half_lag - lo] >= scores[peak] * 0.92:
        bpm = half
    while bpm < 70:
        bpm *= 2
    while bpm > 155:
        bpm /= 2
    return round(bpm)


def compute_key(x, sr=SR):
    """Chroma histogram correlated against major/minor key profiles."""
    win = 4096
    hop = 2048
    if len(x) < win:
        return ""
    frames = np.lib.stride_tricks.sliding_window_view(x, win)[::hop][::2]
    spec = np.abs(np.fft.rfft(frames * np.hanning(win), axis=1))
    freqs = np.fft.rfftfreq(win, 1.0 / sr)
    midi = 69 + 12 * np.log2(np.maximum(freqs, 1.0) / 440.0)
    pc = np.floor(midi + 0.5).astype(int) % 12
    mask = (freqs >= 80) & (freqs <= 2500)
    chroma = np.zeros(12, dtype=np.float64)
    for c in range(12):
        chroma[c] = np.sum(spec[:, mask & (pc == c)] ** 2)
    if chroma.sum() <= 1e-10:
        return ""
    chroma /= chroma.max()
    best = (-1.0, "")
    for root in range(12):
        for name, prof in (("大调", MAJOR), ("小调", MINOR)):
            template = np.roll(prof, root)
            corr = float(np.corrcoef(chroma, template)[0, 1])
            if corr > best[0]:
                best = (corr, f"{NOTE_NAMES[root]} {name}")
    return best[1]


def analyze(path):
    x = decode_mono(path)
    if len(x) < SR * 3:
        return None
    dur = len(x) / SR
    bpm = estimate_bpm(x)
    # RMS energy in dB -> 0..1 (speech/song typical -42..-12 dBFS)
    rms = float(np.sqrt(np.mean(x * x) + 1e-12))
    db = 20 * math.log10(max(rms, 1e-8))
    energy = round(max(0.0, min(1.0, (db + 36.0) / 28.0)), 3)
    # Spectral brightness (centroid) as a rough timbral proxy
    win = 2048
    frames = np.lib.stride_tricks.sliding_window_view(x[:len(x) // win * win], win)[::win]
    spec = np.abs(np.fft.rfft(frames * np.hanning(win), axis=1))
    freqs = np.fft.rfftfreq(win, 1.0 / SR)
    centroid = float(np.sum(spec * freqs) / (np.sum(spec) + 1e-8))
    bright = max(0.0, min(1.0, (centroid - 400.0) / 2600.0))
    tempo = max(0.0, min(1.0, (bpm - 60.0) / 100.0)) if bpm else 0.4
    arousal = max(0.0, min(1.0, 0.60 * energy + 0.40 * tempo))
    valence = max(0.0, min(1.0, 0.50 * energy + 0.30 * bright + 0.20 * tempo - 0.08))
    if arousal >= 0.65 and valence >= 0.50:
        mood = "激昂"
    elif arousal >= 0.58:
        mood = "明快"
    elif arousal >= 0.40 and valence >= 0.48:
        mood = "舒缓"
    elif valence < 0.38:
        mood = "忧郁"
    else:
        mood = "沉静"
    return {
        "bpm": bpm,
        "energy": energy,
        "valence": round(valence, 3),
        "arousal": round(arousal, 3),
        "mood": mood,
        "key": compute_key(x),
        "analyzed": round(dur, 1),
    }


def build_smart(features, cap=80):
    """按节奏与能量给每首歌打分，归入最贴合的一个歌单，每单限 cap 首。"""
    buckets = {"running": [], "morning": [], "night": []}
    for key, f in sorted(features.items()):
        bpm, en, va = f.get("bpm") or 0, f.get("energy") or 0, f.get("valence") or 0
        scores = {}
        if bpm >= 125 and en >= 0.55:
            scores["running"] = round((bpm - 110) / 60.0 + (en - 0.45), 3)
        if 85 <= bpm <= 132 and 0.30 <= en <= 0.78 and va >= 0.35:
            scores["morning"] = round(va + 0.45 * (1 - abs(bpm - 108) / 30.0), 3)
        if bpm <= 105 and en <= 0.72:
            scores["night"] = round(1.3 * (1 - en) + 0.45 * (1 - abs(bpm - 78) / 30.0)
                                    + 0.15 * (1 - va), 3)
        if scores:
            best = max(scores, key=lambda k: scores[k])
            buckets[best].append((scores[best], key))
    return {name: [k for _, k in sorted(vals, key=lambda x: (-x[0], x[1]))[:cap]]
            for name, vals in buckets.items()}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("library_dir")
    ap.add_argument("index_json")
    ap.add_argument("out_json")
    ap.add_argument("--only", default="")
    args = ap.parse_args()

    lib = os.path.abspath(args.library_dir)
    with open(args.index_json, encoding="utf-8") as fp:
        idx = json.load(fp)
    tracks = idx.get("tracks") or {}
    if args.only:
        tracks = {k: v for k, v in tracks.items() if args.only in k}

    out_path = os.path.abspath(args.out_json)
    existing = {}
    if os.path.isfile(out_path) and not args.only:
        try:
            existing = (json.load(open(out_path, encoding="utf-8")) or {}).get("tracks") or {}
        except Exception:
            existing = {}

    features = {}
    ok = fail = 0
    for i, (key, entry) in enumerate(sorted(tracks.items()), 1):
        if entry.get("path"):
            path = entry["path"]
        elif str(key).startswith("abs:"):
            path = str(key)[4:]
        else:
            path = os.path.join(lib, key.replace("/", os.sep))
        if not os.path.isfile(path):
            fail += 1
            continue
        f = analyze(path)
        if f:
            features[key] = f
            ok += 1
        else:
            fail += 1
        if i % 50 == 0 or i == len(tracks):
            print(f"分析进度 {i}/{len(tracks)}  成功 {ok}  跳过 {fail}", flush=True)
    features.update(existing)
    result = {
        "version": 1,
        "generated": datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "tracks": features,
        "smart": build_smart(features),
    }
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as fp:
        json.dump(result, fp, ensure_ascii=False, separators=(",", ":"))
    print("已写入", out_path, "曲目", len(features),
          "歌单", {k: len(v) for k, v in result["smart"].items()}, flush=True)


if __name__ == "__main__":
    main()
