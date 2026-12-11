// お店・施設の名前を OpenStreetMap から取り出して地図に重ねる Leaflet レイヤー。
// Overpass API（無料・キー不要）で、表示範囲にある名前付きのお店・施設を取得する。
// 国土地理院の注記（labels.js）には店名が入っていないため、その補いとして使う。
(function () {
  const ENDPOINT = "https://overpass-api.de/api/interpreter";
  const Z = 15; // この大きさ（約1km四方）の区画ごとに取得してキャッシュする
  const MIN_ZOOM = 16; // これより引いた地図では表示しない
  const KEYS = "shop|amenity|office|tourism|leisure|healthcare|craft";
  // 名前があっても目印にならないものは出さない
  const SKIP = { amenity: ["parking", "parking_space", "bicycle_parking", "bench", "toilets", "waste_basket", "vending_machine", "parking_entrance", "shelter"] };

  const cache = {}; // "x/y" -> Promise<[{name, lat, lng, kind}]>
  let queue = Promise.resolve();

  function tileBounds(x, y) {
    const n = 2 ** Z;
    const lng = (v) => (v / n) * 360 - 180;
    const lat = (v) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
    return { s: lat(y + 1), w: lng(x), n: lat(y), e: lng(x + 1) };
  }

  function kindOf(tags) {
    for (const k of KEYS.split("|")) if (tags[k]) return k;
    return "";
  }

  function parse(json) {
    const out = [];
    for (const el of json.elements || []) {
      const t = el.tags || {};
      const name = t.name || t["name:ja"];
      const lat = el.lat ?? (el.center && el.center.lat);
      const lng = el.lon ?? (el.center && el.center.lon);
      if (!name || lat == null || lng == null) continue;
      const kind = kindOf(t);
      if (SKIP[kind] && SKIP[kind].includes(t[kind])) continue;
      out.push({ name, lat, lng, kind });
    }
    return out;
  }

  function fetchArea(x, y) {
    const b = tileBounds(x, y);
    const q = `[out:json][timeout:25];nwr["name"][~"^(${KEYS})$"~"."](${b.s},${b.w},${b.n},${b.e});out center tags;`;
    // 公開サーバーに負担をかけないよう、1件ずつ順番に問い合わせる
    const p = queue.then(async () => {
      const res = await fetch(ENDPOINT, { method: "POST", body: new URLSearchParams({ data: q }) });
      if (!res.ok) throw new Error("HTTP " + res.status);
      return parse(await res.json());
    });
    queue = p.catch(() => {});
    return p;
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

  const PoiLayer = L.LayerGroup.extend({
    onAdd(map) {
      L.LayerGroup.prototype.onAdd.call(this, map);
      this._areas = {}; // "x/y" -> L.LayerGroup（読み込み中は null）
      map.on("moveend", this._schedule, this);
      this._update();
    },
    onRemove(map) {
      map.off("moveend", this._schedule, this);
      clearTimeout(this._timer);
      this._areas = {};
      L.LayerGroup.prototype.onRemove.call(this, map);
    },
    // 地図を動かしている途中で何度も問い合わせないよう、止まってから読み込む
    _schedule() {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this._update(), 400);
    },
    _update() {
      const map = this._map;
      if (!map) return;
      if (map.getZoom() < MIN_ZOOM) { this.clearLayers(); this._areas = {}; return; }
      const b = map.getBounds(), n = 2 ** Z;
      const tx = (lng) => Math.floor(((lng + 180) / 360) * n);
      const ty = (lat) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
      const want = new Set();
      for (let x = tx(b.getWest()); x <= tx(b.getEast()); x++) {
        for (let y = ty(b.getNorth()); y <= ty(b.getSouth()); y++) want.add(`${x}/${y}`);
      }
      for (const k of Object.keys(this._areas)) {
        if (!want.has(k)) { if (this._areas[k]) this.removeLayer(this._areas[k]); delete this._areas[k]; }
      }
      for (const k of want) {
        if (k in this._areas) continue;
        this._areas[k] = null;
        this._load(k);
      }
    },
    async _load(k) {
      const [x, y] = k.split("/").map(Number);
      try {
        if (!cache[k]) cache[k] = fetchArea(x, y);
        const pois = await cache[k];
        if (!(k in this._areas) || !this._map) return;
        const g = L.layerGroup();
        for (const p of pois) {
          L.marker([p.lat, p.lng], {
            icon: L.divIcon({ className: "gsi-lbl-wrap", html: `<span class="poi-lbl ${p.kind}"><i></i>${esc(p.name)}</span>`, iconSize: null }),
            interactive: false, keyboard: false, pane: "labelPane",
          }).addTo(g);
        }
        this._areas[k] = g;
        this.addLayer(g);
      } catch (e) {
        console.warn("お店・施設の情報を読み込めませんでした", k, e);
        delete cache[k];
        delete this._areas[k];
      }
    },
    getAttribution() { return 'お店・施設: &copy; <a href="https://www.openstreetmap.org/copyright" target="_blank">OpenStreetMap</a> contributors'; },
  });

  window.createPoiLayer = function (map) {
    if (!map.getPane("labelPane")) {
      const pane = map.createPane("labelPane");
      pane.style.zIndex = 450;
      pane.style.pointerEvents = "none";
    }
    return new PoiLayer();
  };
  window._poiInternals = { parse, tileBounds };
})();
