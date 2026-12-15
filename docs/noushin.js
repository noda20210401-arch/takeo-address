// 農業振興地域（農振）と農用地区域（青地）の目安
// データ: 国土数値情報「農業地域」2015年度版（A12、tools/convert_noushin.py で武雄市付近を取り出したもの）。
// 元は5万分の1の土地利用基本計画図で、農用地区域は「参考表示」の扱い。筆単位の正確な区分ではないので、
// 判定は「目安」として出し、境界に近い筆は「境界付近」と添える。
const NOUSHIN_URL = "noushin.geojson";
const NOUSHIN_NEAR_M = 50; // これより境界に近ければ「境界付近」とする（5万分の1で1mm）

let noushinData = null;
function loadNoushin() {
  if (!noushinData) {
    noushinData = fetch(NOUSHIN_URL).then((r) => {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then((fc) => {
      // 判定を速くするため、ポリゴンごとに外周の範囲を持っておく
      const polys = [];
      for (const f of fc.features) {
        const g = f.geometry;
        for (const p of g.type === "Polygon" ? [g.coordinates] : g.coordinates) {
          let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
          for (const [x, y] of p[0]) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
          polys.push({ kind: f.properties.kind, bbox: [x0, y0, x1, y1], rings: p });
        }
      }
      return { fc, polys };
    }).catch((e) => { noushinData = null; throw e; });
  }
  return noushinData;
}

function createNoushinLayer(map) {
  const group = L.layerGroup();
  group.on("add", async () => {
    if (group.getLayers().length) return;
    try {
      const { fc } = await loadNoushin();
      if (!map.hasLayer(group) || group.getLayers().length) return;
      // 農振地域は市のほぼ全体に掛かるので枠線だけ、青地（農用地区域）は青く塗る
      L.geoJSON(fc, {
        filter: (f) => f.properties.kind === "nogyo",
        style: { color: "#f5c400", weight: 2, dashArray: "8 6", fill: false },
        interactive: false,
      }).addTo(group);
      L.geoJSON(fc, {
        filter: (f) => f.properties.kind === "noyochi",
        style: { color: "#1a73e8", weight: 1.5, fillColor: "#1a73e8", fillOpacity: 0.22 },
        interactive: false,
      }).addTo(group);
    } catch (e) { /* 読めなければ何も描かない（筆の表示には影響させない） */ }
  });
  return group;
}

function noushinRingHas(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// 点 (x, y) から、その種類の区域の境界までの最短距離（m）。範囲外のポリゴンは粗く飛ばす
function noushinEdgeDist(polys, kind, x, y, limit) {
  const kx = 111320 * Math.cos(y * Math.PI / 180), ky = 110950;
  const dx = limit / kx, dy = limit / ky;
  let best = Infinity;
  for (const p of polys) {
    if (p.kind !== kind) continue;
    const [x0, y0, x1, y1] = p.bbox;
    if (x < x0 - dx || x > x1 + dx || y < y0 - dy || y > y1 + dy) continue;
    for (const r of p.rings) {
      for (let i = 1; i < r.length; i++) {
        const ax = (r[i - 1][0] - x) * kx, ay = (r[i - 1][1] - y) * ky;
        const bx = (r[i][0] - x) * kx, by = (r[i][1] - y) * ky;
        const vx = bx - ax, vy = by - ay, l2 = vx * vx + vy * vy;
        const t = l2 ? Math.max(0, Math.min(1, -(ax * vx + ay * vy) / l2)) : 0;
        best = Math.min(best, Math.hypot(ax + t * vx, ay + t * vy));
      }
    }
  }
  return best;
}

function noushinInside(polys, kind, x, y) {
  return polys.some((p) => p.kind === kind && x >= p.bbox[0] && x <= p.bbox[2] && y >= p.bbox[1] && y <= p.bbox[3]
    && noushinRingHas(p.rings[0], x, y) && !p.rings.slice(1).some((h) => noushinRingHas(h, x, y)));
}

// 筆（GeoJSON Feature）の農振区分の目安。{ cls: "ao"|"shiro"|"gai", near: bool, text }
async function noushinOf(f) {
  const { polys } = await loadNoushin();
  const ring = f.geometry.coordinates[0];
  const pts = ring.slice(0, -1);
  const x = pts.reduce((s, p) => s + p[0], 0) / pts.length, y = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  // 中心と頂点のうち、青地の範囲に入っている割合で判定する
  const all = [[x, y], ...pts];
  const n = all.filter(([px, py]) => noushinInside(polys, "noyochi", px, py)).length;
  let cls, near;
  if (n === all.length) cls = "ao";
  else if (n > 0) { cls = "ao"; near = true; }
  else cls = noushinInside(polys, "nogyo", x, y) ? "shiro" : "gai";
  if (!near && cls !== "gai") near = noushinEdgeDist(polys, "noyochi", x, y, NOUSHIN_NEAR_M) < NOUSHIN_NEAR_M;
  const base = { ao: "青地（農用地区域）", shiro: "白地（農振地域内・農用地区域外）", gai: "農振地域外" }[cls];
  return { cls, near, text: `${base}${near ? "・境界付近" : ""}` };
}
