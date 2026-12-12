#!/usr/bin/env python3
"""Download z=12 OSM tiles covering the entire Greater Montreal transit area."""

import os
import shutil
import time
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
TILE_DIR = os.path.join(BASE_DIR, "data", "tiles")
RTL_TILES = os.path.join(os.path.dirname(BASE_DIR), "rtl-live-map", "data", "tiles")
os.makedirs(TILE_DIR, exist_ok=True)

Z = 12
X_MIN, X_MAX = 1205, 1215  # 11 tiles wide
Y_MIN, Y_MAX = 1462, 1467  # 6 tiles tall

headers = {"User-Agent": "GrandMontreal-Timelapse/1.0 (local personal animation)"}

copied = 0
downloaded = 0
for x in range(X_MIN, X_MAX + 1):
    for y in range(Y_MIN, Y_MAX + 1):
        fname = f"{Z}_{x}_{y}.png"
        out = os.path.join(TILE_DIR, fname)
        if os.path.exists(out):
            continue
        src_rtl = os.path.join(RTL_TILES, fname)
        if os.path.exists(src_rtl):
            shutil.copy2(src_rtl, out)
            copied += 1
            continue
        url = f"https://tile.openstreetmap.org/{Z}/{x}/{y}.png"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=15) as resp:
            with open(out, "wb") as f:
                f.write(resp.read())
        downloaded += 1
        time.sleep(0.04)

print(f"Tiles ready in {TILE_DIR}: {copied} reused from RTL, {downloaded} newly downloaded.")
