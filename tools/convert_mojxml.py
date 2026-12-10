#!/usr/bin/env python3
"""法務局 地図XML（登記所備付地図データ）を、Webページ用の小さなGeoJSONに変換する。

使い方:
  python3 tools/convert_mojxml.py <XMLを置いたフォルダ> <出力フォルダ>

出力:
  <出力>/index.json           大字の一覧と、各大字で使えるファイル
  <出力>/<大字コード>/<冠称><千番台>.geojson   本番（ハイフン前）を1000ごとに分けた筆ポリゴン（例: 11.geojson, 乙12.geojson）
  <出力>/skipped.json         任意座標系などで変換できなかった地図

座標は 平面直角座標系（JGD2011）を緯度経度に逆変換する（GRS80, Gauss-Krüger, 国土地理院の式）。
"""
import json
import math
import os
import re
import sys
from collections import defaultdict

from lxml import etree

# 本番の前に付く「甲」「乙」「又」などの冠称
CHIBAN_RE = re.compile(r"^((?:甲|乙|丙|丁)?又?)(\d+)")

NS = {"t": "http://www.moj.go.jp/MINJI/tizuxml", "z": "http://www.moj.go.jp/MINJI/tizuzumen"}

# 平面直角座標系の原点（系番号: (緯度, 経度)）
ORIGINS = {
    1: (33.0, 129.5), 2: (33.0, 131.0), 3: (36.0, 132 + 1 / 6), 4: (33.0, 133.5),
    5: (36.0, 134 + 1 / 3), 6: (36.0, 136.0), 7: (36.0, 137 + 1 / 6), 8: (36.0, 138.5),
    9: (36.0, 139 + 5 / 6), 10: (40.0, 140 + 5 / 6), 11: (44.0, 140.25), 12: (44.0, 142.25),
    13: (44.0, 144.25), 14: (26.0, 142.0), 15: (26.0, 127.5), 16: (26.0, 124.0),
    17: (26.0, 131.0), 18: (20.0, 136.0), 19: (26.0, 154.0),
}


class PlaneToLatLon:
    """国土地理院「平面直角座標から緯度経度への換算」(河瀬 2011) の実装。"""

    def __init__(self, zone):
        a = 6378137.0
        F = 298.257222101
        self.m0 = 0.9999
        n = 1.0 / (2 * F - 1)
        self.phi0 = math.radians(ORIGINS[zone][0])
        self.lam0 = math.radians(ORIGINS[zone][1])
        self.Abar = self.m0 * a / (1 + n) * (1 + n**2 / 4 + n**4 / 64)
        A = [1 + n**2 / 4 + n**4 / 64, -3 / 2 * (n - n**3 / 8 - n**5 / 64),
             15 / 16 * (n**2 - n**4 / 4), -35 / 48 * (n**3 - 5 / 16 * n**5),
             315 / 512 * n**4, -693 / 1280 * n**5]
        self.beta = [None, n / 2 - 2 / 3 * n**2 + 37 / 96 * n**3 - n**4 / 360 - 81 / 512 * n**5,
                     n**2 / 48 + n**3 / 15 - 437 / 1440 * n**4 + 46 / 105 * n**5,
                     17 / 480 * n**3 - 37 / 840 * n**4 - 209 / 4480 * n**5,
                     4397 / 161280 * n**4 - 11 / 504 * n**5,
                     4583 / 161280 * n**5]
        self.delta = [None, 2 * n - 2 / 3 * n**2 - 2 * n**3 + 116 / 45 * n**4 + 26 / 45 * n**5 - 2854 / 675 * n**6,
                      7 / 3 * n**2 - 8 / 5 * n**3 - 227 / 45 * n**4 + 2704 / 315 * n**5 + 2323 / 945 * n**6,
                      56 / 15 * n**3 - 136 / 35 * n**4 - 1262 / 105 * n**5 + 73814 / 2835 * n**6,
                      4279 / 630 * n**4 - 332 / 35 * n**5 - 399572 / 14175 * n**6,
                      4174 / 315 * n**5 - 144838 / 6237 * n**6,
                      601676 / 22275 * n**6]
        p0 = self.phi0
        self.Sbar = self.m0 * a / (1 + n) * (A[0] * p0 + sum(A[j] * math.sin(2 * j * p0) for j in range(1, 6)))

    def __call__(self, x, y):
        xi = (x + self.Sbar) / self.Abar
        eta = y / self.Abar
        xi2 = xi - sum(self.beta[j] * math.sin(2 * j * xi) * math.cosh(2 * j * eta) for j in range(1, 6))
        eta2 = eta - sum(self.beta[j] * math.cos(2 * j * xi) * math.sinh(2 * j * eta) for j in range(1, 6))
        chi = math.asin(math.sin(xi2) / math.cosh(eta2))
        lat = chi + sum(self.delta[j] * math.sin(2 * j * chi) for j in range(1, 7))
        lon = self.lam0 + math.atan(math.sinh(eta2) / math.cos(xi2))
        return math.degrees(lat), math.degrees(lon)


def text(el, path):
    r = el.find(path, NS)
    return r.text if r is not None else None


def convert_file(path):
    tree = etree.parse(path)
    root = tree.getroot()
    crs = text(root, "t:座標系") or ""
    m = re.match(r"公共座標(\d+)系", crs)
    meta = {"file": os.path.basename(path), "地図名": text(root, "t:地図名"), "座標系": crs}
    if not m:
        return None, meta
    tf = PlaneToLatLon(int(m.group(1)))
    space = root.find("t:空間属性", NS)

    points = {}
    for p in space.iterfind("z:GM_Point", NS):
        pos = p.find("z:GM_Point.position/z:DirectPosition", NS)
        points[p.get("id")] = (float(text(pos, "z:X")), float(text(pos, "z:Y")))

    curves = {}
    for c in space.iterfind("z:GM_Curve", NS):
        pts = []
        for col in c.iterfind("z:GM_Curve.segment/z:GM_LineString/z:GM_LineString.controlPoint/z:GM_PointArray.column", NS):
            d = col.find("z:GM_Position.direct", NS)
            if d is not None:
                pts.append((float(text(d, "z:X")), float(text(d, "z:Y"))))
            else:
                ref = col.find("z:GM_Position.indirect/z:GM_PointRef.point", NS)
                pts.append(points[ref.get("idref")])
        curves[c.get("id")] = pts

    def ring(r):
        chain = []
        first = None
        for g in r.iterfind("z:GM_CompositeCurve.generator", NS):
            seg = curves[g.get("idref")]
            if not chain:
                first = g.get("idref")
                chain = list(seg)
                continue
            if len(chain) == len(curves[first]) and seg[0] != chain[-1] and seg[-1] != chain[-1] \
                    and chain[0] in (seg[0], seg[-1]):
                chain.reverse()  # 最初の線だけ向きが逆だった場合
            if seg[0] == chain[-1]:
                chain.extend(seg[1:])
            elif seg[-1] == chain[-1]:
                chain.extend(reversed(seg[:-1]))
            else:
                chain.extend(seg)
        if chain and chain[0] != chain[-1]:
            chain.append(chain[0])
        out = []
        for x, y in chain:
            lat, lon = tf(x, y)
            out.append([round(lon, 6), round(lat, 6)])
        return out

    surfaces = {}
    for s in space.iterfind("z:GM_Surface", NS):
        b = s.find("z:GM_Surface.patch/z:GM_Polygon/z:GM_Polygon.boundary/z:GM_SurfaceBoundary", NS)
        rings = [ring(b.find("z:GM_SurfaceBoundary.exterior/z:GM_Ring", NS))]
        for inner in b.iterfind("z:GM_SurfaceBoundary.interior/z:GM_Ring", NS):
            rings.append(ring(inner))
        surfaces[s.get("id")] = rings

    feats = []
    for h in root.find("t:主題属性", NS).iterfind("t:筆", NS):
        shape = h.find("t:形状", NS)
        if shape is None or shape.get("idref") not in surfaces:
            continue
        feats.append({
            "type": "Feature",
            "properties": {
                "oaza_code": text(h, "t:大字コード"),
                "oaza": text(h, "t:大字名"),
                "chiban": text(h, "t:地番"),
                "seido": text(h, "t:精度区分"),
                "zahyo": text(h, "t:座標値種別"),
                "map": meta["地図名"],
            },
            "geometry": {"type": "Polygon", "coordinates": surfaces[shape.get("idref")]},
        })
    return feats, meta


def main():
    src, dst = sys.argv[1], sys.argv[2]
    os.makedirs(dst, exist_ok=True)
    buckets = defaultdict(list)
    oaza_names = {}
    skipped = []
    files = sorted(f for f in os.listdir(src) if f.endswith(".xml"))
    for i, f in enumerate(files):
        feats, meta = convert_file(os.path.join(src, f))
        if feats is None:
            skipped.append(meta)
            continue
        for ft in feats:
            p = ft["properties"]
            if not p["chiban"] or not p["oaza_code"]:
                continue
            m = CHIBAN_RE.match(p["chiban"])
            if not m:
                continue  # 道・水・地区外・筆界未定地など、地番で検索しないもの
            if p["oaza"]:
                oaza_names[p["oaza_code"]] = p["oaza"]
            buckets[(p["oaza_code"], f"{m.group(1) or ''}{int(m.group(2)) // 1000}")].append(ft)
        print(f"[{i + 1}/{len(files)}] {f} {len(feats)}", file=sys.stderr)

    index = defaultdict(lambda: {"name": None, "blocks": [], "count": 0})
    for (code, blk), feats in sorted(buckets.items()):
        os.makedirs(os.path.join(dst, code), exist_ok=True)
        for ft in feats:
            ft["properties"]["oaza"] = ft["properties"]["oaza"] or oaza_names.get(code)
        with open(os.path.join(dst, code, f"{blk}.geojson"), "w", encoding="utf-8") as fp:
            json.dump({"type": "FeatureCollection", "features": feats}, fp, ensure_ascii=False, separators=(",", ":"))
        e = index[code]
        e["name"] = oaza_names.get(code)
        e["blocks"].append(blk)
        e["count"] += len(feats)
    with open(os.path.join(dst, "index.json"), "w", encoding="utf-8") as fp:
        json.dump(dict(sorted(index.items(), key=lambda kv: kv[1]["name"] or "")), fp, ensure_ascii=False, indent=1)
    with open(os.path.join(dst, "skipped.json"), "w", encoding="utf-8") as fp:
        json.dump(skipped, fp, ensure_ascii=False, indent=1)
    print(f"done: {sum(len(v) for v in buckets.values())} parcels, skipped maps: {len(skipped)}", file=sys.stderr)


if __name__ == "__main__":
    main()
