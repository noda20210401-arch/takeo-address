"""佐賀県の「森林計画図」(Shapefile) から、武雄市の森林計画の対象森林を1つの区域にまとめて GeoJSON にする。

山の保全区域（佐賀県豊かな山を未来へつなぐ条例）の区域図はさがもりマップでしか公開されておらず、
その利用規約が二次的使用を禁止しているため、ツールには重ねられない。代わりに、県がオープンデータ
（CC BY 4.0）として公開している森林計画図を「参考」として表示する。保全区域と同じ範囲とは限らない。

データ: BODIK「森林簿及び森林計画図データ」 https://data.bodik.jp/dataset/410004_shinrin
  森林計画図（shp及びkmz）.zip の中の 森林計画図_shp.zip/412066_武雄市/森林計画図_武雄市_<大字>.shp
  座標系は JGD2011 平面直角座標系 第2系、文字コードは Shift_JIS。

使い方（shapely と pyproj が必要: pip install shapely pyproj）:
  python3 tools/convert_shinrin.py <武雄市の .shp があるフォルダ> docs/shinrin.geojson

小班（5万件ほど）は1つずつ持つと重いので、全部を1つの区域にまとめ（境界線を消し）、
数mの間引きをしてから緯度経度に直す。林種などの属性は持たない。
"""
import glob
import json
import os
import struct
import sys

from pyproj import Transformer
import numpy as np
from shapely import make_valid, transform, union_all
from shapely.geometry import MultiPolygon, Polygon, mapping

TOL = 2.0  # 間引きの許容量（m）
MIN_HOLE = 50.0  # これより小さい穴（㎡）は消す（小班の継ぎ目にできる細かいすき間）
TO_LONLAT = Transformer.from_crs("EPSG:6670", "EPSG:6668", always_xy=True)


def read_shp(path):
    """ポリゴン (type 5) を shapely の Polygon の一覧にする（外周は時計回り・穴は反時計回り）。"""
    b = open(path, "rb").read()
    off, out = 100, []
    while off < len(b):
        _, length = struct.unpack(">ii", b[off:off + 8])
        rec = b[off + 8:off + 8 + length * 2]
        off += 8 + length * 2
        if struct.unpack("<i", rec[:4])[0] != 5:
            continue
        nparts, npts = struct.unpack("<ii", rec[36:44])
        parts = list(struct.unpack(f"<{nparts}i", rec[44:44 + 4 * nparts])) + [npts]
        base = 44 + 4 * nparts
        pts = struct.unpack(f"<{npts * 2}d", rec[base:base + 16 * npts])
        rings = [[(pts[2 * k], pts[2 * k + 1]) for k in range(parts[i], parts[i + 1])] for i in range(nparts)]
        outers = [r for r in rings if Polygon(r).exterior.is_ccw is False]
        holes = [r for r in rings if Polygon(r).exterior.is_ccw is True]
        for o in outers:
            po = Polygon(o)
            mine = [h for h in holes if po.contains(Polygon(h).representative_point())]
            out.append(make_valid(Polygon(o, mine)))
    return out


def drop_small_holes(geom):
    polys = geom.geoms if isinstance(geom, MultiPolygon) else [geom]
    return MultiPolygon([Polygon(p.exterior, [h for h in p.interiors if Polygon(h).area >= MIN_HOLE]) for p in polys])


def main(src, dst):
    polys = []
    for shp in sorted(glob.glob(os.path.join(src, "*.shp"))):
        polys += read_shp(shp)
    merged = union_all(polys)
    merged = MultiPolygon([g for g in getattr(merged, "geoms", [merged]) if isinstance(g, Polygon)])
    merged = drop_small_holes(merged).simplify(TOL, preserve_topology=True)
    geom = mapping(transform(merged, lambda c: np.column_stack(TO_LONLAT.transform(c[:, 0], c[:, 1]))))
    rnd = lambda c: [[round(x, 6), round(y, 6)] for x, y in c]
    coords = [[rnd(r) for r in p] for p in geom["coordinates"]]
    fc = {"type": "FeatureCollection", "features": [{
        "type": "Feature",
        "properties": {"kind": "shinrin"},
        "geometry": {"type": "MultiPolygon", "coordinates": coords},
    }]}
    with open(dst, "w", encoding="utf-8") as f:
        json.dump(fc, f, ensure_ascii=False, separators=(",", ":"))
    print(dst, f"小班 {len(polys)} 件 → 区域 {len(coords)} 個", f"{os.path.getsize(dst) / 1e6:.1f}MB")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
