// 山の保全区域（佐賀県豊かな山を未来へつなぐ条例、令和8年10月1日施行）の目安
// 区域内の土地の売買・賃貸借などは、契約の40日前までに市町への届出が必要。
// データ: さがもりマップ（佐賀県）の「山の保全区域」の地図画像から区域を輪郭に直したもの（県の了承済み、
// tools/fetch_hozen.mjs で作成）。画像からなぞったので境界は数mずれることがあり、判定は「目安」とする。
// noushin.js の noushinRingHas / noushinEdgeDist の考え方を使う。
const HOZEN_URL = "hozen.geojson";
const SAGAMORI_URL = "https://www2.wagmap.jp/pref-saga-morimap/Portal"; // トップページはリンクフリー
const HOZEN_NEAR_M = 5; // これより境界に近ければ「境界付近」とする（なぞりのずれは多くが2.5m以内）

let hozenData = null;
function loadHozen() {
  if (!hozenData) {
    hozenData = fetch(HOZEN_URL).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then((fc) => {
      const polys = [];
      for (const f of fc.features) {
        const g = f.geometry;
        if (!g) continue;
        for (const p of g.type === "Polygon" ? [g.coordinates] : g.coordinates) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const [x, y] of p[0]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
          polys.push({ kind: "hozen", bbox: [x0, y0, x1, y1], rings: p });
        }
      }
      return { fc, polys };
    }).catch((e) => { hozenData = null; throw e; });
  }
  return hozenData;
}

function createHozenLayer(map) {
  const group = L.layerGroup();
  group.on("add", async () => {
    if (group.getLayers().length) return;
    try {
      const { fc } = await loadHozen();
      if (!map.hasLayer(group) || group.getLayers().length) return;
      L.geoJSON(fc, {
        style: { color: "#d4380d", weight: 1.5, fillColor: "#ff7a45", fillOpacity: 0.28 },
        interactive: false,
      }).addTo(group);
    } catch (e) { /* 読めなければ何も描かない（筆の表示には影響させない） */ }
  });
  return group;
}

function hozenInside(polys, x, y) {
  return polys.some((p) => x >= p.bbox[0] && x <= p.bbox[2] && y >= p.bbox[1] && y <= p.bbox[3]
    && noushinRingHas(p.rings[0], x, y) && !p.rings.slice(1).some((h) => noushinRingHas(h, x, y)));
}

// 筆（GeoJSON Feature）が保全区域に掛かるか。{ cls: "in"|"part"|"out", near: bool, text }
async function hozenOf(f) {
  const { polys } = await loadHozen();
  const pts = f.geometry.coordinates[0].slice(0, -1);
  const x = pts.reduce((s, p) => s + p[0], 0) / pts.length, y = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  // 中心と頂点のうち、区域に入っている割合で判定する
  const all = [[x, y], ...pts];
  const n = all.filter(([px, py]) => hozenInside(polys, px, py)).length;
  const cls = n === all.length ? "in" : n > 0 ? "part" : "out";
  // 全部入っている・全く入っていないときも、境界が近ければ添える
  const near = cls === "part" || all.some(([px, py]) => noushinEdgeDist(polys, "hozen", px, py, HOZEN_NEAR_M) < HOZEN_NEAR_M);
  const base = { in: "区域内（届出が必要な可能性）", part: "一部が区域内（届出が必要な可能性）", out: "区域外" }[cls];
  return { cls, near, text: `${base}${near && cls !== "part" ? "・境界付近" : ""}` };
}
