// 佐賀県「さがもりマップ」の地図画像から、山の保全区域（赤の塗りつぶし）を取り出して GeoJSON にする。
//   node tools/fetch_hozen.mjs <筆データ docs/data> <作業フォルダ> <出力 geojson> --agreed
// サイトの利用規約に同意済みの人だけが --agreed を付けて実行すること（付けないと何も取得しない）。
// 取得は1秒に1回。作業フォルダに途中結果を残すので、止まっても同じコマンドで続きから動く。
import fs from 'fs'; import path from 'path'; import zlib from 'zlib';
const [dataDir, work, out] = process.argv.slice(2);
if (!process.argv.includes('--agreed')) { console.error('利用規約に同意してから --agreed を付けて実行してください'); process.exit(1); }
const BASE = 'https://www2.wagmap.jp/pref-saga-morimap';
const S = 0.6254;            // 1/2500 のときの m/画素（実測）
const SHIFT = 0.75;          // 画像中心からのずれ（画素、実測）
const W = 2000, STEP = 1960; // 1枚の大きさと間隔（画素）
const E0 = -105000, N0 = 32000; // 格子の原点（平面直角座標系 第II系、左上）
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- 平面直角座標系 第II系（原点 33N, 131E）⇔ 経緯度（国土地理院の式。逆変換は反復） ---
const F = 1 / 298.257222101, n = F / (2 - F), rad = Math.PI / 180;
const A = [1 + n*n/4 + n**4/64, -1.5*(n - n**3/8 - n**5/64), 15/16*(n*n - n**4/4), -35/48*(n**3 - 5/16*n**5), 315/512*n**4, -693/1280*n**5];
const al = [0, n/2 - 2/3*n*n + 5/16*n**3 + 41/180*n**4, 13/48*n*n - 3/5*n**3 + 557/1440*n**4, 61/240*n**3 - 103/140*n**4, 49561/161280*n**4];
const K = 0.9999 * 6378137 / (1 + n);
let S0 = A[0] * 33 * rad; for (let j = 1; j < 6; j++) S0 += A[j] * Math.sin(2 * j * 33 * rad); S0 *= K;
function tm(lon, lat) {
  const ph = lat * rad, dl = (lon - 131) * rad, k = 2 * Math.sqrt(n) / (1 + n);
  const t = Math.sinh(Math.atanh(Math.sin(ph)) - k * Math.atanh(k * Math.sin(ph)));
  const xi = Math.atan2(t, Math.cos(dl)), et = Math.atanh(Math.sin(dl) / Math.sqrt(1 + t * t));
  let x = xi, y = et;
  for (let j = 1; j < 5; j++) { x += al[j] * Math.sin(2*j*xi) * Math.cosh(2*j*et); y += al[j] * Math.cos(2*j*xi) * Math.sinh(2*j*et); }
  return [K * A[0] * y, K * A[0] * x - S0];
}
function inv(e, nn) {
  let lon = 131 + e / 93300, lat = 33 + nn / 110900;
  for (let i = 0; i < 12; i++) { const [a, b] = tm(lon, lat); lon += (e - a) / 93300; lat += (nn - b) / 110900; }
  return [lon, lat];
}

// --- PNG（非インターレース） ---
function decodePNG(b) {
  if (b.readUInt32BE(0) !== 0x89504e47) throw Error('PNGではない応答: ' + b.toString('utf8', 0, 80));
  let p = 8, w, h, bd, ct, pal; const id = [];
  while (p < b.length) {
    const len = b.readUInt32BE(p), t = b.toString('latin1', p + 4, p + 8), d = b.subarray(p + 8, p + 8 + len); p += 12 + len;
    if (t === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); bd = d[8]; ct = d[9]; if (d[12]) throw Error('interlace'); }
    else if (t === 'PLTE') pal = d; else if (t === 'IDAT') id.push(d); else if (t === 'IEND') break;
  }
  if (bd !== 8) throw Error('bit depth ' + bd);
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct], st = w * ch, r = zlib.inflateSync(Buffer.concat(id)), o = Buffer.alloc(st * h);
  for (let y = 0; y < h; y++) {
    const f = r[y * (st + 1)], q = y * st;
    for (let x = 0; x < st; x++) {
      const a = x >= ch ? o[q+x-ch] : 0, u = y ? o[q+x-st] : 0, c = x >= ch && y ? o[q+x-st-ch] : 0; let z = 0;
      if (f === 1) z = a; else if (f === 2) z = u; else if (f === 3) z = (a + u) >> 1;
      else if (f === 4) { const e = a+u-c, P = Math.abs(e-a), Q = Math.abs(e-u), R = Math.abs(e-c); z = P <= Q && P <= R ? a : Q <= R ? u : c; }
      o[q+x] = r[y * (st + 1) + 1 + x] + z;
    }
  }
  return { w, h, px: i => ct === 3 ? [pal[o[i]*3], pal[o[i]*3+1], pal[o[i]*3+2]] : ch < 3 ? [o[i*ch], o[i*ch], o[i*ch]] : [o[i*ch], o[i*ch+1], o[i*ch+2]] };
}

// --- 通信 ---
let cookie = '';
async function http(url, body) {
  for (let i = 0; ; i++) {
    await sleep(1000 * (i + 1) ** 2);
    try {
      const r = await fetch(url, { method: body ? 'POST' : 'GET', body, headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) } });
      const c = r.headers.getSetCookie().map(s => s.split(';')[0]).find(s => s.startsWith('ASP.NET_SessionId')); if (c) cookie = c;
      if (!r.ok) throw Error('HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (e) { if (i >= 4) throw e; console.error('再試行', e.message); }
  }
}
async function session() {
  cookie = '';
  await http(BASE + '/Agreement?IsPost=False&MapId=3');
  await http(BASE + '/Agreement/Agree', 'MapId=3');
  // 46 = 山の保全区域。背景は森林基本図（白地に青系の線だけで、赤と混ざらない）
  const j = JSON.parse(await http(BASE + '/Map/SaveParameter', `pgFlg=0&fids=&iork=false&pfmd=1&mid=3&mps=2500&siz=${W},${W}&mcl=46%2C1%2C1%2C1&mtl=46&mtp=shinrin&mucl=&mul=&gom=permeate&inOpe=0&outOpe=0`));
  return j.JsonResult.id;
}

// --- 対象の升目: 市内の筆がある所だけ ---
const parcels = [];
for (const c of fs.readdirSync(dataDir)) {
  const d = path.join(dataDir, c); if (!fs.statSync(d).isDirectory()) continue;
  for (const f of fs.readdirSync(d)) {
    const j = JSON.parse(fs.readFileSync(path.join(d, f))); if (!j.features) continue;
    for (const x of j.features) {
      const g = x.geometry, ps = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
      const [lo, la] = ps[0][0][0]; if (lo < 129.85 || lo > 130.2 || la < 33.0 || la > 33.32) continue; // 位置のおかしい筆を除く
      parcels.push({ p: x.properties, polys: ps.map(q => q.map(r => r.map(v => { const [e, m] = tm(...v); return [(e - E0) / S, (N0 - m) / S]; }))) });
    }
  }
}
const count = new Map;
for (const a of parcels) for (const q of a.polys) for (const [x, y] of q[0]) { const k = Math.floor(x / STEP) + '_' + Math.floor(y / STEP); count.set(k, (count.get(k) || 0) + 1); }
const tiles = [...count].filter(([, c]) => c >= 20).map(([k]) => k.split('_').map(Number)).sort((a, b) => a[1] - b[1] || a[0] - b[0]);
console.log('筆', parcels.length, '升目', tiles.length);

fs.mkdirSync(work, { recursive: true });
let tss = null, done = 0, stamp = Date.now();
for (const [tx, ty] of tiles) {
  const f = path.join(work, `${tx}_${ty}.gz`);
  if (!fs.existsSync(f)) {
    if (!tss || Date.now() - stamp > 10 * 60e3) { tss = await session(); stamp = Date.now(); }
    const [lon, lat] = inv(E0 + (tx + .5) * STEP * S, N0 - (ty + .5) * STEP * S);
    const d = .01; // 範囲の引数は中心と縮尺から決まるため目安でよい
    const b = await http(`${BASE}/Map/GetMapImage?pgFlg=0&fids=&iork=false&tss=${tss}&prj=2&cp=${lon.toFixed(9)},${lat.toFixed(9)}&mps=2500&siz=${W},${W}&dm=0&xmax=${lon+d}&xmin=${lon-d}&ymax=${lat+d}&ymin=${lat-d}&img=1&mtp=shinrin`);
    const im = decodePNG(b); if (im.w !== W || im.h !== W) throw Error('size');
    const m = Buffer.alloc(W * W); for (let i = 0; i < m.length; i++) { const [R, G, B] = im.px(i); m[i] = R - Math.max(G, B) > 30 ? 1 : 0; }
    fs.writeFileSync(f, zlib.gzipSync(m));
  }
  if (++done % 20 === 0) console.log('取得', done, '/', tiles.length);
}

// --- 1枚の大きなビット画像にまとめる ---
const tx0 = Math.min(...tiles.map(t => t[0])), ty0 = Math.min(...tiles.map(t => t[1]));
const GW = (Math.max(...tiles.map(t => t[0])) - tx0 + 1) * STEP + 2, GH = (Math.max(...tiles.map(t => t[1])) - ty0 + 1) * STEP + 2;
const RB = (GW + 7) >> 3, raw = new Uint8Array(RB * GH), bits = new Uint8Array(RB * GH), seen = new Uint8Array(RB * GH);
const get = (a, x, y) => x >= 0 && y >= 0 && x < GW && y < GH ? a[y * RB + (x >> 3)] >> (x & 7) & 1 : 0;
const set = (a, x, y) => { a[y * RB + (x >> 3)] |= 1 << (x & 7); };
const M = (W - STEP) / 2; let seam = 0, seamN = 0;
const tileAt = new Map;
for (const [tx, ty] of tiles) {
  const m = zlib.gunzipSync(fs.readFileSync(path.join(work, `${tx}_${ty}.gz`)));
  for (let y = 0; y < STEP; y++) for (let x = 0; x < STEP; x++) if (m[(y + M) * W + x + M]) set(raw, (tx - tx0) * STEP + x + 1, (ty - ty0) * STEP + y + 1);
  // 隣と重なる帯で、つなぎ目のずれを確かめる
  const strip = (f) => { const b = Buffer.alloc(M * 2 * W); for (let y = 0; y < W; y++) for (let x = 0; x < M * 2; x++) b[y * M * 2 + x] = m[y * W + f + x]; return b; };
  const L = tileAt.get((tx - 1) + '_' + ty); if (L) { const c = strip(0); for (let i = 0; i < c.length; i++) { seamN++; seam += c[i] !== L[i]; } }
  tileAt.set(tx + '_' + ty, strip(STEP));
}
console.log('つなぎ目の不一致', (seam / seamN * 100).toFixed(2) + '%');
// 区域の枠線（約2画素）の外側半分だけ太って見えるので、1画素内側に戻す
for (let y = 1; y < GH - 1; y++) for (let x = 1; x < GW - 1; x++) if (get(raw, x, y) && get(raw, x-1, y) && get(raw, x+1, y) && get(raw, x, y-1) && get(raw, x, y+1)) set(bits, x, y);

// --- 輪郭をたどる（区域を右に見て進む。外周は面積が正、穴は負） ---
const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
const RF = [[0, 0], [-1, 0], [-1, -1], [0, -1]], LF = [[0, -1], [0, 0], [-1, 0], [-1, -1]]; // 進行方向の右前・左前の画素
function simplify(r, tol) { // Douglas-Peucker（閉じた輪）
  const N = r.length; let far = 0, fd = -1; for (let i = 0; i < N; i++) { const d = (r[i][0]-r[0][0])**2 + (r[i][1]-r[0][1])**2; if (d > fd) { fd = d; far = i; } }
  const q = [...r, r[0]], keep = new Uint8Array(N + 1); keep[0] = keep[far] = keep[N] = 1;
  const st = [[0, far], [far, N]];
  while (st.length) { const [a, b] = st.pop(); let m = tol * tol, k = -1; const [ax, ay] = q[a], vx = q[b][0]-ax, vy = q[b][1]-ay, L = vx*vx+vy*vy;
    for (let i = a + 1; i < b; i++) { let t = L ? ((q[i][0]-ax)*vx + (q[i][1]-ay)*vy) / L : 0; t = Math.max(0, Math.min(1, t)); const d = (q[i][0]-ax-t*vx)**2 + (q[i][1]-ay-t*vy)**2; if (d > m) { m = d; k = i; } }
    if (k > 0) { keep[k] = 1; st.push([a, k], [k, b]); } }
  return q.filter((_, i) => keep[i] && i < N);
}
const area = r => { let s = 0; for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += r[j][0] * r[i][1] - r[i][0] * r[j][1]; return s / 2; };
const outers = [], holes = []; const PX = S * S;
for (let y = 1; y < GH - 1; y++) for (let x = 1; x < GW - 1; x++) {
  if (!(bits[y * RB + (x >> 3)])) { x |= 7; continue; }
  if (!get(bits, x, y) || get(bits, x, y - 1) || get(seen, x, y)) continue;
  let X = x, Y = y, d = 0; const ring = [];
  do {
    if (d === 0) set(seen, X, Y);
    X += DX[d]; Y += DY[d];
    const nd = !get(bits, X + RF[d][0], Y + RF[d][1]) ? (d + 1) & 3 : get(bits, X + LF[d][0], Y + LF[d][1]) ? (d + 3) & 3 : d;
    if (nd !== d) ring.push([X, Y]); d = nd;
  } while (X !== x || Y !== y || d !== 0);
  const a = area(ring) * PX; if (a > 0 ? a < 30 : a > -300) continue; // 30㎡未満の点と、300㎡未満の穴（減色で等高線や数字が抜けたもの）は除く
  const r = simplify(ring, 2 / S); if (r.length < 4) continue;
  let b = [1e9, 1e9, -1, -1]; for (const [u, v] of r) { b = [Math.min(b[0], u), Math.min(b[1], v), Math.max(b[2], u), Math.max(b[3], v)]; }
  (a > 0 ? outers : holes).push({ r, a, b, h: [] });
}
const inR = (r, x, y) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i][1] > y) !== (r[j][1] > y) && x < (r[j][0]-r[i][0]) * (y-r[i][1]) / (r[j][1]-r[i][1]) + r[i][0]) c = !c; return c; };
outers.sort((p, q) => p.a - q.a); let lost = 0;
for (const h of holes) { const [hx, hy] = h.r[0]; const o = outers.find(o => hx >= o.b[0] && hx <= o.b[2] && hy >= o.b[1] && hy <= o.b[3] && o.a > -h.a && inR(o.r, hx + .01, hy + .01)); if (o) o.h.push(h); else lost++; }

// --- 市内の筆に掛かるものだけ残す ---
// 筆の代表点（内側の点）で区域内かを調べ、区域側に印を付ける
const toG = ([x, y]) => [x - tx0 * STEP + 1, y - ty0 * STEP + 1];
let touched = new Set, res = [];
for (const a of parcels) {
  let tot = 0, hit = 0, parea = 0;
  for (const q of a.polys) {
    const rs = q.map(r => r.map(toG)); parea += Math.abs(area(rs[0])) * PX;
    const ys = rs[0].map(v => v[1]), y0 = Math.min(...ys), y1 = Math.max(...ys), step = Math.max(1, (y1 - y0) / 24);
    for (let y = y0 + step / 2; y < y1; y += step) { const xs = []; for (const r of rs) for (let i = 1; i < r.length; i++) if ((r[i][1] > y) !== (r[i-1][1] > y)) xs.push((r[i][0]-r[i-1][0]) * (y-r[i-1][1]) / (r[i][1]-r[i-1][1]) + r[i-1][0]);
      xs.sort((p, q) => p - q); for (let i = 0; i + 1 < xs.length; i += 2) for (let x = xs[i] + step / 2; x < xs[i+1]; x += step) { tot++; if (get(bits, Math.floor(x + SHIFT), Math.floor(y + SHIFT))) { hit++; if (hit % 20 === 1) touched.add(Math.floor(x + SHIFT) + ',' + Math.floor(y + SHIFT)); } } }
  }
  res.push({ ...a.p, r: tot ? hit / tot : null, m2: parea });
}
const pts = [...touched].map(s => s.split(',').map(Number)).sort((p, q) => p[0] - q[0]), pxs = pts.map(p => p[0]);
const lb = v => { let a = 0, b = pxs.length; while (a < b) { const m = (a + b) >> 1; pxs[m] < v ? a = m + 1 : b = m; } return a; };
const keep = outers.filter(o => { for (let i = lb(o.b[0]); i < pts.length && pts[i][0] <= o.b[2]; i++) if (pts[i][1] >= o.b[1] && pts[i][1] <= o.b[3] && inR(o.r, pts[i][0] + .5, pts[i][1] + .5)) return true; return false; });

// --- 出力 ---
const toLL = r => { const c = r.map(([x, y]) => inv(E0 + (x - 1 + tx0 * STEP - SHIFT) * S, N0 - (y - 1 + ty0 * STEP - SHIFT) * S).map(v => +v.toFixed(6))); c.push(c[0]); return c; };
const coords = keep.map(o => [toLL(o.r).reverse(), ...o.h.map(h => toLL(h.r).reverse())]);
const fetched = new Date(fs.statSync(path.join(work, tiles.map(t => t.join('_') + '.gz').at(-1))).mtimeMs + 9 * 3600e3).toISOString().slice(0, 10);
fs.writeFileSync(out, JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { source: 'さがもりマップ 山の保全区域（佐賀県）', fetched, note: '地図画像から輪郭をなぞった目安' }, geometry: { type: 'MultiPolygon', coordinates: coords } }] }));
fs.writeFileSync(path.join(work, 'parcels.json'), JSON.stringify(res));
console.log('区域', keep.length, '（市外のみ等で除外', outers.length - keep.length, '）穴', keep.reduce((s, o) => s + o.h.length, 0), '所属不明の穴', lost);
console.log('面積 ha', (keep.reduce((s, o) => s + o.a + o.h.reduce((t, h) => t + h.a, 0), 0) / 1e4).toFixed(1), '頂点', coords.flat(2).length, 'サイズMB', (fs.statSync(out).size / 1e6).toFixed(2));
