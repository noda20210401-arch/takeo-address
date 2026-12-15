"""国土数値情報「農業地域」(A12) のシェープファイルから、武雄市付近の
農業振興地域（農業地域）と農用地区域（青地）を取り出して GeoJSON にする。

使い方:
  # https://nlftp.mlit.go.jp/ksj/gml/datalist/KsjTmplt-A12.html から A12-15_41_GML.zip を取得
  unzip A12-15_41_GML.zip -d a12
  python3 tools/convert_noushin.py a12 docs/noushin.geojson

シェープファイルは標準ライブラリだけで読む（外部パッケージ不要）。
ファイル名の末尾 05 が農業地域、06 が農用地区域。座標系は JGD2000 緯度経度。
"""
import glob
import json
import os
import struct
import sys

# 武雄市を囲む範囲（少し広め）。この範囲に掛かる区域だけ残す
BBOX = (129.85, 33.05, 130.16, 33.31)
TOL = 3.0  # 間引きの許容量（m）
KINDS = {"05": "nogyo", "06": "noyochi"}


def read_dbf(path):
    b = open(path, "rb").read()
    n, hl, rl = struct.unpack("<4xIHH", b[:12])
    fields, p = [], 32
    while b[p] != 0x0D:
        fields.append((b[p:p + 11].split(b"\0")[0].decode("ascii"), b[p + 16]))
        p += 32
    rows, off = [], hl
    for _ in range(n):
        rec, q, row = b[off:off + rl], 1, {}
        off += rl
        for name, size in fields:
            row[name] = rec[q:q + size].decode("cp932", errors="replace").strip()
            q += size
        rows.append(row)
    return rows


def read_shp(path):
    """ポリゴン (type 5) のレコードごとに、リングの一覧を返す。"""
    b = open(path, "rb").read()
    off, out = 100, []
    while off < len(b):
        _, length = struct.unpack(">ii", b[off:off + 8])
        rec = b[off + 8:off + 8 + length * 2]
        off += 8 + length * 2
        if struct.unpack("<i", rec[:4])[0] != 5:
            out.append(None)
            continue
        bbox = struct.unpack("<4d", rec[4:36])
        nparts, npts = struct.unpack("<ii", rec[36:44])
        parts = list(struct.unpack(f"<{nparts}i", rec[44:44 + 4 * nparts])) + [npts]
        base = 44 + 4 * nparts
        pts = struct.unpack(f"<{npts * 2}d", rec[base:base + 16 * npts])
        rings = []
        for i in range(nparts):
            ring = [(pts[2 * k], pts[2 * k + 1]) for k in range(parts[i], parts[i + 1])]
            rings.append(ring)
        out.append((bbox, rings))
    return out


def signed_area(ring):
    return sum(x1 * y2 - x2 * y1 for (x1, y1), (x2, y2) in zip(ring, ring[1:] + ring[:1])) / 2


def point_in_ring(x, y, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def simplify(ring, tol):
    """Douglas-Peucker で点を間引く（tol はメートル）。元データは5万分の1なので数mの間引きは影響しない。"""
    if len(ring) < 5:
        return ring
    ky = 111000.0
    kx = ky * 0.837  # cos(33.2°)
    keep = [False] * len(ring)
    keep[0] = keep[-1] = True
    stack = [(0, len(ring) - 1)]
    while stack:
        a, b = stack.pop()
        (xa, ya), (xb, yb) = ring[a], ring[b]
        dx, dy = (xb - xa) * kx, (yb - ya) * ky
        L2 = dx * dx + dy * dy
        far, idx = 0.0, -1
        for i in range(a + 1, b):
            px, py = (ring[i][0] - xa) * kx, (ring[i][1] - ya) * ky
            if L2 == 0:
                d2 = px * px + py * py
            else:
                t = max(0.0, min(1.0, (px * dx + py * dy) / L2))
                d2 = (px - t * dx) ** 2 + (py - t * dy) ** 2
            if d2 > far:
                far, idx = d2, i
        if far > tol * tol:
            keep[idx] = True
            stack += [(a, idx), (idx, b)]
    out = [p for p, k in zip(ring, keep) if k]
    return out if len(out) >= 4 else ring


def to_geometry(rings):
    """シェープファイルの決まり（外周は時計回り・穴は反時計回り）で外周と穴を組み立てる。"""
    outers, holes = [], []
    for r in rings:
        r = simplify(r, TOL)
        (outers if signed_area(r) < 0 else holes).append(r)
    polys = [[o] for o in outers]
    for h in holes:
        for poly in polys:
            if point_in_ring(*h[0], poly[0]):
                poly.append(h)
                break
    rnd = lambda r: [[round(x, 6), round(y, 6)] for x, y in r]
    # GeoJSON の向き（外周は反時計回り）に直す
    polys = [[rnd(p[0][::-1])] + [rnd(h[::-1]) for h in p[1:]] for p in polys]
    if len(polys) == 1:
        return {"type": "Polygon", "coordinates": polys[0]}
    return {"type": "MultiPolygon", "coordinates": polys}


def main(src, dst):
    features = []
    for shp in sorted(glob.glob(os.path.join(src, "*.shp"))):
        kind = KINDS.get(os.path.basename(shp)[-6:-4])
        if not kind:
            continue
        rows = read_dbf(shp[:-4] + ".dbf")
        for row, rec in zip(rows, read_shp(shp)):
            if not rec:
                continue
            (x0, y0, x1, y1), rings = rec
            if x1 < BBOX[0] or x0 > BBOX[2] or y1 < BBOX[1] or y0 > BBOX[3]:
                continue
            features.append({
                "type": "Feature",
                "properties": {"kind": kind, "year": row.get("FIS_YEAR", "")},
                "geometry": to_geometry(rings),
            })
    with open(dst, "w", encoding="utf-8") as f:
        json.dump({"type": "FeatureCollection", "features": features}, f, ensure_ascii=False, separators=(",", ":"))
    print(dst, {k: sum(1 for x in features if x["properties"]["kind"] == k) for k in KINDS.values()})


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
