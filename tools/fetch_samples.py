#!/usr/bin/env python3
"""Download and encode the accompaniment piano (Versilian VCSL Steinway B, CC0 1.0).
The saxophones are built by build_sax_bank.py.
"""
import concurrent.futures
import os
import subprocess
import tempfile
import urllib.parse

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SOUNDS_DIR = os.path.join(ROOT, "sounds")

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
