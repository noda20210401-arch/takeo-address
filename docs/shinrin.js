// 森林計画図（参考）: 山の保全区域の届出（佐賀県豊かな山を未来へつなぐ条例、令和8年10月1日施行）の目安
// 保全区域の区域図は「さがもりマップ」でしか公開されておらず、利用規約で二次的使用が禁止されているため重ねられない。
// 代わりに県のオープンデータ「森林計画図」（CC BY 4.0、tools/convert_shinrin.py で武雄市分を1つの区域にまとめたもの）を出す。
// 保全区域と同じ範囲とは限らないので、判定は「参考」とし、さがもりマップで確かめるよう案内する。
// noushin.js の noushinRingHas を使う。
const SHINRIN_URL = "shinrin.geojson";
const SAGAMORI_URL = "https://www2.wagmap.jp/pref-saga-morimap/Portal"; // トップページはリンクフリー

let shinrinData = null;
function loadShinrin() {
  if (!shinrinData) {
    shinrinData = fetch(SHINRIN_URL).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then((fc) => {
      const polys = [];
      for (const f of fc.features) {
        const g = f.geometry;
        for (const p of g.type === "Polygon" ? [g.coordinates] : g.coordinates) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const [x, y] of p[0]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
          polys.push({ bbox: [x0, y0, x1, y1], rings: p });
        }
      }
      return { fc, polys };
    }).catch((e) => { shinrinData = null; throw e; });
  }
  return shinrinData;
}

function createShinrinLayer(map) {
  const group = L.layerGroup();
  group.on("add", async () => {
    if (group.getLayers().length) return;
    try {
      const { fc } = await loadShinrin();
      if (!map.hasLayer(group) || group.getLayers().length) return;
      L.geoJSON(fc, {
        style: { color: "#2e9e44", weight: 1.5, fillColor: "#2e9e44", fillOpacity: 0.25 },
        interactive: false,
      }).addTo(group);
    } catch (e) { /* 読めなければ何も描かない（筆の表示には影響させない） */ }
  });
  return group;
}

function shinrinInside(polys, x, y) {
  return polys.some((p) => x >= p.bbox[0] && x <= p.bbox[2] && y >= p.bbox[1] && y <= p.bbox[3]
    && noushinRingHas(p.rings[0], x, y) && !p.rings.slice(1).some((h) => noushinRingHas(h, x, y)));
}

// 筆（GeoJSON Feature）が森林計画図の森林に掛かるか。{ cls: "in"|"part"|"out", text }
async function shinrinOf(f) {
  const { polys } = await loadShinrin();
  const pts = f.geometry.coordinates[0].slice(0, -1);
  const x = pts.reduce((s, p) => s + p[0], 0) / pts.length, y = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  // 中心と頂点のうち、森林の範囲に入っている割合で判定する
  const all = [[x, y], ...pts];
  const n = all.filter(([px, py]) => shinrinInside(polys, px, py)).length;
  const cls = n === all.length ? "in" : n > 0 ? "part" : "out";
  return { cls, text: { in: "森林計画図の森林", part: "一部が森林計画図の森林", out: "森林外" }[cls] };
}
