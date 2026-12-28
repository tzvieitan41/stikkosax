#!/usr/bin/env python3
"""Build sounds/<sax>/{f,p}<midi>.mp3 from a local clone of MTG Solo Saxophones (CC BY 4.0).

  git clone --depth 1 https://github.com/sfzinstruments/MTG.SoloSax
  python3 tools/build_sax_bank.py <clone dir>

f = loud layer, every semitone. p = soft layer, every second semitone.
Each note is tuned by measurement, starts at its real attack and is matched in loudness.
"""
import concurrent.futures
import os
import re
import subprocess
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SR = 44100
SECONDS = 3.6
TARGET_DB = {"f": -17.0, "p": -21.0}
SAXES = {"alto": "alt", "tenor": "ten", "soprano": "sop", "baritone": "bar"}


def decode(path, rate=SR):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"],
        capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32).astype(np.float64)


def cents_off(x, midi):
    """Median distance in cents from the wanted pitch, over the steady part."""
    f0 = 440 * 2 ** ((midi - 69) / 12)
    lo, hi = int(SR / (f0 * 1.06)) - 1, int(SR / (f0 / 1.06)) + 2
    out = []
    for t in np.arange(0.4, min(2.4, len(x) / SR - 0.4), 0.2):
        seg = x[int(t * SR):int(t * SR) + 6000 + hi]
        d = np.array([np.sum((seg[:6000] - seg[k:k + 6000]) ** 2) for k in range(lo, hi)])
        i = int(np.argmin(d))
        if not 0 < i < len(d) - 1:
            continue
        a, b, c = d[i - 1:i + 2]
        lag = lo + i + (a - c) / (2 * (a - 2 * b + c))
        out.append(1200 * np.log2(SR / lag / f0))
    return float(np.median(out)) if out else 0.0


def build(src, sax, layer, midi, sample, sfz_tune):
    x = decode(src)
    # The SFZ tuning gets close enough for the +-1 semitone search window; measure the rest.
    ratio = 2 ** (sfz_tune / 1200)
    x = np.interp(np.arange(0, len(x) - 1, ratio), np.arange(len(x)), x)
    ratio = 2 ** (-cents_off(x, midi) / 1200)
    x = np.interp(np.arange(0, len(x) - 1, ratio), np.arange(len(x)), x)
    left = cents_off(x, midi)

    win = int(0.01 * SR)
    env = np.sqrt(np.convolve(x * x, np.ones(win) / win, "same"))
    level = np.sqrt(np.mean(x[int(0.4 * SR):int(2.0 * SR)] ** 2))
    start = max(0, int(np.argmax(env > level * 0.12)) - int(0.008 * SR))
    x = x[start:start + int(SECONDS * SR)]
    # Drop the player's own release so that a loop never reaches it
    env = env[start:start + len(x)]
    x = x[:int(np.nonzero(env > level * 0.5)[0][-1])]
    x *= 10 ** (TARGET_DB[layer] / 20) / level
    peak = np.abs(x).max()
    if peak > 0.95:
        x *= 0.95 / peak
    fi, fo = int(0.004 * SR), int(0.03 * SR)
    x[:fi] *= np.linspace(0, 1, fi)
    x[-fo:] *= np.linspace(1, 0, fo)

    out = os.path.join(ROOT, "sounds", sax, f"{layer}{midi}.mp3")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-",
         "-c:a", "libmp3lame", "-b:a", "96k", out],
        input=x.astype(np.float32).tobytes(), check=True)
    return sax, layer, midi, len(x) / SR, left, os.path.getsize(out)


def main():
    lib = os.path.join(sys.argv[1], "MTG Solo Saxophones")
    jobs = []
    with concurrent.futures.ProcessPoolExecutor() as pool:
        for sax, short in SAXES.items():
            for layer, step in (("f", 1), ("p", 2)):
                n = 0
                for line in open(os.path.join(lib, "Data", f"{short}_{layer}_rr1.txt")):
                    key = re.search(r"key=(\d+)", line)
                    if not line.startswith("<region>") or not key:
                        continue
                    n += 1
                    if (n - 1) % step:
                        continue
                    sample = re.search(r"sample=([^\s.]+)", line).group(1)
                    tune = re.search(r"tune=([-\d.]+)", line)
                    jobs.append(pool.submit(
                        build, os.path.join(lib, "Samples", sample + ".flac"), sax, layer,
                        int(key.group(1)), sample, float(tune.group(1)) if tune else 0.0))
        rows = sorted(j.result() for j in jobs)
    for sax in SAXES:
        for layer in "fp":
            r = [x for x in rows if x[0] == sax and x[1] == layer]
            print(f"{sax} {layer}: {[x[2] for x in r]}")
            print(f"   {sum(x[5] for x in r) / 1e6:.2f} MB, shortest {min(x[3] for x in r):.2f}s,"
                  f" worst tuning {max((abs(x[4]), x[2]) for x in r)}")


if __name__ == "__main__":
    main()
