#!/usr/bin/env python3
"""地図をタップした地点の筆を探すための位置索引（docs/data/grid.json）を作る。

使い方:
  python3 tools/build_grid.py docs/data

市域を CELL 度ごとのマス目に分け、マスごとに「そのマスに掛かる筆を含むデータファイル」を記録する。
ページはタップ地点のマスに載っているファイルだけを読み込んで、点が入っている筆を探す。
convert_mojxml.py でデータを作り直したら、このスクリプトも実行し直すこと。
"""
import json
import math
import os
import sys
from collections import defaultdict

CELL = 0.005  # 度（南北 約550m・東西 約470m）


def main():
    root = sys.argv[1]
    index = json.load(open(os.path.join(root, "index.json"), encoding="utf-8"))
    cells = defaultdict(set)
    files = []
    for code, e in index.items():
        for blk in e["blocks"]:
            name = f"{code}/{blk}"
            fid = len(files)
            files.append(name)
            fc = json.load(open(os.path.join(root, code, f"{blk}.geojson"), encoding="utf-8"))
            for f in fc["features"]:
                xs = [p[0] for p in f["geometry"]["coordinates"][0]]
                ys = [p[1] for p in f["geometry"]["coordinates"][0]]
                for i in range(math.floor(min(xs) / CELL), math.floor(max(xs) / CELL) + 1):
                    for j in range(math.floor(min(ys) / CELL), math.floor(max(ys) / CELL) + 1):
                        cells[f"{i},{j}"].add(fid)
    out = {"cell": CELL, "files": files, "cells": {k: sorted(v) for k, v in sorted(cells.items())}}
    with open(os.path.join(root, "grid.json"), "w", encoding="utf-8") as fp:
        json.dump(out, fp, ensure_ascii=False, separators=(",", ":"))
    per = [len(v) for v in cells.values()]
    print(f"cells: {len(cells)}, files per cell: avg {sum(per) / len(per):.1f}, max {max(per)}", file=sys.stderr)


if __name__ == "__main__":
    main()
