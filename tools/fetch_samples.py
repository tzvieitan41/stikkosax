#!/usr/bin/env python3
"""Download and encode compact, studio-tuned real saxophone & piano MP3 samples
for StikkoSax from open-licensed GitHub repositories:
  - MTG Solo Saxophones (CC BY 4.0): Alto, Tenor, Soprano, Baritone
  - Versilian VCSL Steinway B Grand Piano (CC0 1.0 Public Domain)
"""
import concurrent.futures
import math
import os
import re
import subprocess
import tempfile
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOUNDS_DIR = os.path.join(ROOT, "sounds")

# 12 evenly-spaced region indices (1-based, every 3 semitones -> max +-1 semitone shift)
SAX_PICKS = {
    "alto":     ("alt_f_rr1.txt", [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 33]),
    "tenor":    ("ten_f_rr1.txt", [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 33]),
    "soprano":  ("sop_f_rr1.txt", [1, 4, 7, 10, 13, 16, 19, 22, 25, 28, 31, 33]),
    "baritone": ("bar_f_rr1.txt", [2, 5, 8, 11, 14, 17, 20, 23, 26, 29, 32, 34]),
}

PIANO_PICKS = [
    (36, "JHPiano_Sus_Close_C2_vl2_rr1.wav"),
    (40, "JHPiano_Sus_Close_E2_vl2_rr1.wav"),
    (44, "JHPiano_Sus_Close_G#2_vl2_rr1.wav"),
    (48, "JHPiano_Sus_Close_C3_vl2_rr1.wav"),
    (52, "JHPiano_Sus_Close_E3_vl2_rr1.wav"),
    (56, "JHPiano_Sus_Close_G#3_vl2_rr1.wav"),
    (60, "JHPiano_Sus_Close_C4_vl2_rr1.wav"),
    (64, "JHPiano_Sus_Close_E4_vl2_rr1.wav"),
]


def gh_raw(endpoint, out_path):
    with open(out_path, "wb") as f:
        subprocess.run(
            ["gh", "api", "-H", "Accept: application/vnd.github.raw", endpoint],
            stdout=f,
            check=True,
        )


def gh_text(endpoint):
    res = subprocess.run(
        ["gh", "api", "-H", "Accept: application/vnd.github.raw", endpoint],
        capture_output=True,
        text=True,
        check=True,
    )
    return res.stdout


def parse_sfz_regions(text):
    regions = {}
    for idx, line in enumerate(text.splitlines(), 1):
        line = line.strip()
        if not line.startswith("<region>"):
            continue
        key_m = re.search(r"key=(\d+)", line)
        samp_m = re.search(r"sample=([^\s]+)", line)
        vol_m = re.search(r"volume=([-\d.]+)", line)
        tune_m = re.search(r"tune=([-\d.]+)", line)
        if not key_m or not samp_m:
            continue
        regions[idx] = {
            "midi": int(key_m.group(1)),
            "sample": samp_m.group(1).replace(".$EXT", ".flac"),
            "volume": float(vol_m.group(1)) if vol_m else 0.0,
            "tune": float(tune_m.group(1)) if tune_m else 0.0,
        }
    return regions


def process_sax_sample(sax_name, info, tmpdir):
    midi = info["midi"]
    sample = info["sample"]
    tune = info["tune"]
    vol = info["volume"]
    out_dir = os.path.join(SOUNDS_DIR, sax_name)
    os.makedirs(out_dir, exist_ok=True)
    out_mp3 = os.path.join(out_dir, f"m{midi}.mp3")
    raw_flac = os.path.join(tmpdir, f"{sax_name}_{midi}.flac")

    ep = f"repos/sfzinstruments/MTG.SoloSax/contents/MTG%20Solo%20Saxophones/Samples/{urllib.parse.quote(sample)}"
    gh_raw(ep, raw_flac)

    # Apply exact SFZ pitch correction (cents) + volume trim + tight attack trim + smooth tail fade
    rate = 48000.0 * math.pow(2.0, tune / 1200.0)
    # Boost gentle baseline +4dB so sax cuts cleanly alongside backing tracks without clipping
    gain_db = vol + 3.5
    af = (
        f"silenceremove=start_periods=1:start_threshold=-40dB:start_silence=0.004,"
        f"asetrate={rate:.2f},aresample=44100,"
        f"highpass=f=55,volume={gain_db:.2f}dB,"
        f"alimiter=limit=0.92:attack=3:release=40,"
        f"atrim=0:2.6,afade=t=in:st=0:d=0.008,afade=t=out:st=2.25:d=0.35"
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-i", raw_flac,
            "-af", af,
            "-ac", "1", "-ar", "44100",
            "-c:a", "libmp3lame", "-b:a", "96k",
            out_mp3,
        ],
        check=True,
    )
    return (sax_name, midi, os.path.getsize(out_mp3))


def process_piano_sample(midi, fname, tmpdir):
    out_dir = os.path.join(SOUNDS_DIR, "piano")
    os.makedirs(out_dir, exist_ok=True)
    out_mp3 = os.path.join(out_dir, f"m{midi}.mp3")
    raw_wav = os.path.join(tmpdir, f"piano_{midi}.wav")

    ep = (
        "repos/sgossner/VCSL/contents/"
        "Chordophones/Zithers/Grand%20Piano%2C%20Steinway%20B/Sus/"
        + urllib.parse.quote(fname)
    )
    gh_raw(ep, raw_wav)

    af = (
        "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.004,"
        "highpass=f=40,volume=4dB,"
        "alimiter=limit=0.92:attack=3:release=50,"
        "atrim=0:2.8,afade=t=out:st=2.2:d=0.6"
    )
    subprocess.run(
        [
            "ffmpeg", "-y", "-v", "error",
            "-i", raw_wav,
            "-af", af,
            "-ac", "1", "-ar", "44100",
            "-c:a", "libmp3lame", "-b:a", "96k",
            out_mp3,
        ],
        check=True,
    )
    return ("piano", midi, os.path.getsize(out_mp3))


def main():
    tasks = []
    with tempfile.TemporaryDirectory() as tmpdir:
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
            for sax_name, (txt_name, indices) in SAX_PICKS.items():
                ep = f"repos/sfzinstruments/MTG.SoloSax/contents/MTG%20Solo%20Saxophones/Data/{urllib.parse.quote(txt_name)}"
                regions = parse_sfz_regions(gh_text(ep))
                for idx in indices:
                    if idx in regions:
                        tasks.append(pool.submit(process_sax_sample, sax_name, regions[idx], tmpdir))

            for midi, fname in PIANO_PICKS:
                tasks.append(pool.submit(process_piano_sample, midi, fname, tmpdir))

            totals = {}
            for fut in concurrent.futures.as_completed(tasks):
                bank, midi, sz = fut.result()
                totals.setdefault(bank, []).append((midi, sz))

        for bank in sorted(totals):
            items = sorted(totals[bank])
            kb = sum(sz for _, sz in items) / 1024.0
            midis = [m for m, _ in items]
            print(f"{bank:10s}: {len(items):2d} samples ({kb:6.1f} KB) midis={midis}")


if __name__ == "__main__":
    main()
