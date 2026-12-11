// 航空写真の上に、建物名・施設名・地名などの注記を重ねる Leaflet レイヤー。
// 国土地理院 最適化ベクトルタイル（optimal_bvmap-v1, キー不要）の注記レイヤー「Anno」の文字だけを取り出して表示する。
// https://github.com/gsi-cyberjapan/optimal_bvmap
(function () {
  const URL_TMPL = "https://cyberjapandata.gsi.go.jp/xyz/optimal_bvmap-v1/{z}/{x}/{y}.pbf";
  const MAX_DATA_ZOOM = 16; // z17 以上は z16 のタイルを使う
  const MIN_ZOOM = 14; // これより引いた地図では表示しない（文字が多すぎるため）

  // ---- 最小限の Mapbox Vector Tile (protobuf) 読み取り ----
  function reader(buf) {
    let pos = 0;
    const r = {
      get pos() { return pos; },
      set pos(v) { pos = v; },
      end: buf.length,
      varint() {
        let val = 0, mul = 1, b;
        do { b = buf[pos++]; val += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
        return val;
      },
      skip(wire) {
        if (wire === 0) r.varint();
        else if (wire === 1) pos += 8;
        else if (wire === 2) { const len = r.varint(); pos += len; }
        else if (wire === 5) pos += 4;
        else throw new Error("unsupported wire type " + wire);
      },
      bytes() { const len = r.varint(); const s = buf.subarray(pos, pos + len); pos += len; return s; },
      string() { return new TextDecoder().decode(r.bytes()); },
    };
    return r;
  }

  function packed(bytes) {
    const r = reader(bytes), out = [];
    while (r.pos < bytes.length) out.push(r.varint());
    return out;
  }

  function readValue(bytes) {
    const r = reader(bytes);
    let v = null;
    while (r.pos < bytes.length) {
      const tag = r.varint(), field = tag >> 3, wire = tag & 7;
      if (field === 1) v = r.string();
      else if (field === 2) { v = new DataView(bytes.buffer, bytes.byteOffset + r.pos, 4).getFloat32(0, true); r.pos += 4; }
      else if (field === 3) { v = new DataView(bytes.buffer, bytes.byteOffset + r.pos, 8).getFloat64(0, true); r.pos += 8; }
      else if (field === 4 || field === 5) v = r.varint();
      else if (field === 6) { const n = r.varint(); v = n % 2 ? -(n + 1) / 2 : n / 2; }
      else if (field === 7) v = !!r.varint();
      else r.skip(wire);
    }
    return v;
  }

  // 指定レイヤーの地物を {props, x, y(タイル内座標 0..1)} の配列で返す（先頭の頂点だけ使う）
  function decodeLayer(buf, wanted) {
    const r = reader(buf), out = [];
    while (r.pos < r.end) {
      const tag = r.varint(), field = tag >> 3, wire = tag & 7;
      if (field !== 3 || wire !== 2) { r.skip(wire); continue; }
      const lb = r.bytes(), lr = reader(lb);
      let name = "", extent = 4096;
      const keys = [], values = [], feats = [];
      while (lr.pos < lb.length) {
        const t = lr.varint(), f = t >> 3, w = t & 7;
        if (f === 1) name = lr.string();
        else if (f === 2) feats.push(lr.bytes());
        else if (f === 3) keys.push(lr.string());
        else if (f === 4) values.push(readValue(lr.bytes()));
        else if (f === 5) extent = lr.varint();
        else lr.skip(w);
      }
      if (name !== wanted) continue;
      for (const fb of feats) {
        const fr = reader(fb);
        let tags = [], geom = [];
        while (fr.pos < fb.length) {
          const t = fr.varint(), f = t >> 3, w = t & 7;
          if (f === 2) tags = packed(fr.bytes());
          else if (f === 4) geom = packed(fr.bytes());
          else fr.skip(w);
        }
        if (geom.length < 3) continue;
        const zz = (n) => (n >> 1) ^ -(n & 1);
        const props = {};
        for (let i = 0; i + 1 < tags.length; i += 2) props[keys[tags[i]]] = values[tags[i + 1]];
        out.push({ props, x: zz(geom[1]) / extent, y: zz(geom[2]) / extent });
      }
    }
    return out;
  }

  async function fetchTile(z, x, y) {
    const res = await fetch(URL_TMPL.replace("{z}", z).replace("{x}", x).replace("{y}", y));
    if (!res.ok) return null;
    let buf = new Uint8Array(await res.arrayBuffer());
    // サーバーが gzip のまま返した場合に備える
    if (buf[0] === 0x1f && buf[1] === 0x8b && typeof DecompressionStream !== "undefined") {
      buf = new Uint8Array(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
    }
    return buf;
  }

  function tileToLatLng(z, x, y) {
    const n = 2 ** z;
    const lng = (x / n) * 360 - 180;
    const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))) * 180) / Math.PI;
    return L.latLng(lat, lng);
  }

  const LabelLayer = L.LayerGroup.extend({
    onAdd(map) {
      L.LayerGroup.prototype.onAdd.call(this, map);
      this._tiles = {}; // "z/x/y" -> L.LayerGroup（読み込み中は null）
      this._cache = this._cache || {};
      map.on("moveend", this._update, this);
      this._update();
    },
    onRemove(map) {
      map.off("moveend", this._update, this);
      L.LayerGroup.prototype.onRemove.call(this, map);
    },
    _update() {
      const map = this._map;
      if (!map) return;
      const zoom = Math.round(map.getZoom());
      if (zoom < MIN_ZOOM) { this.clearLayers(); this._tiles = {}; return; }
      const z = Math.min(zoom, MAX_DATA_ZOOM);
      const b = map.getBounds(), n = 2 ** z;
      const tx = (lng) => Math.floor(((lng + 180) / 360) * n);
      const ty = (lat) => Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
      const want = new Set();
      for (let x = tx(b.getWest()); x <= tx(b.getEast()); x++) {
        for (let y = ty(b.getNorth()); y <= ty(b.getSouth()); y++) want.add(`${z}/${x}/${y}`);
      }
      for (const k of Object.keys(this._tiles)) {
        if (!want.has(k)) { if (this._tiles[k]) this.removeLayer(this._tiles[k]); delete this._tiles[k]; }
      }
      for (const k of want) {
        if (k in this._tiles) continue;
        this._tiles[k] = null;
        this._load(k);
      }
    },
    async _load(k) {
      const [z, x, y] = k.split("/").map(Number);
      try {
        if (!this._cache[k]) this._cache[k] = fetchTile(z, x, y).then((buf) => (buf ? decodeLayer(buf, "Anno") : []));
        const feats = await this._cache[k];
        if (!(k in this._tiles) || !this._map) return; // 読み込み中に範囲外になった
        const g = L.layerGroup();
        for (const f of feats) {
          const text = String(f.props.vt_text || "").trim();
          // 標高点・等高線の数値など、数字だけの注記は場所の目印にならないので出さない
          if (!text || /^[-+]?[\d.,]+m?$/.test(text.normalize("NFKC"))) continue;
          const vertical = String(f.props.vt_arrng) === "2";
          const html = `<span class="gsi-lbl${vertical ? " v" : ""}">${text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])}</span>`;
          L.marker(tileToLatLng(z, x + f.x, y + f.y), {
            icon: L.divIcon({ className: "gsi-lbl-wrap", html, iconSize: null }),
            interactive: false, keyboard: false, pane: "labelPane",
          }).addTo(g);
        }
        this._tiles[k] = g;
        this.addLayer(g);
      } catch (e) {
        console.warn("注記タイルを読み込めませんでした", k, e);
        delete this._cache[k];
        delete this._tiles[k]; // 次に地図を動かしたときに再取得する
      }
    },
  });

  window.createGsiLabelLayer = function (map) {
    if (!map.getPane("labelPane")) {
      const pane = map.createPane("labelPane");
      pane.style.zIndex = 450; // 筆の輪郭(400)より上、ポップアップより下
      pane.style.pointerEvents = "none";
    }
    return new LabelLayer();
  };
  window._gsiLabelInternals = { decodeLayer, tileToLatLng };
})();
