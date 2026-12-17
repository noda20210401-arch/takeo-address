// スマホで「画面全体が真っ白」になるのを防ぐための Service Worker。
// ホーム画面から開いたページは、裏にいる間にスマホに落とされると、戻ったときに最初から読み込み直す。
// 電波が弱い・圏外だとその読み込みが終わらず、再読み込みボタンもない真っ白な画面のまま止まってしまう。
// そこでページ本体と筆データを端末に保存しておき、電波が悪いときは保存した分ですぐ開けるようにする。
const VERSION = "v1";
const SHELL = `shell-${VERSION}`; // ページ本体（更新されうるので、まずネットを見る）
const DATA = "data-v1"; // 筆データ・農振データ（変わらないので、保存した分を先に使う）
const DATA_MAX = 60; // 保存しておく筆データのファイル数（1ファイル0.5〜1.5MB）
const NET_WAIT_MS = 3000; // これ以上ネットの返事が遅ければ、保存した分を出す

const SHELL_FILES = [
  "./", "index.html", "labels.js", "poi.js", "noushin.js", "hozen.js", "shinrin.js",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css",
  "vendor/leaflet/images/layers.png", "vendor/leaflet/images/layers-2x.png",
  "data/index.json", "data/grid.json",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return; // 地図タイルなど外部のものはブラウザに任せる
  const path = url.pathname;
  if (/\/data\/\d+\/[^/]+\.geojson$/.test(path) || path.endsWith("/noushin.geojson") || path.endsWith("/hozen.geojson") || path.endsWith("/shinrin.geojson")) {
    e.respondWith(cacheFirst(req));
  } else {
    e.respondWith(networkFirst(req));
  }
});

// ネットを先に見て、遅い・つながらないときは保存した分を返す。ネットから取れたら保存し直す
async function networkFirst(req) {
  const cache = await caches.open(SHELL);
  const key = req.mode === "navigate" ? "index.html" : req;
  const net = fetch(req).then((res) => {
    if (res.ok) cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  const cached = await cache.match(key, { ignoreSearch: true });
  if (!cached) return net;
  const timeout = new Promise((r) => setTimeout(() => r(null), NET_WAIT_MS));
  try {
    const res = await Promise.race([net, timeout]);
    if (res && res.ok) return res;
  } catch (err) { /* 圏外など */ }
  net.catch(() => {});
  return cached;
}

async function cacheFirst(req) {
  const cache = await caches.open(DATA);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone()).catch(() => {});
    trim(cache);
  }
  return res;
}

// 古いものから消して、保存する量を抑える
async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - DATA_MAX; i++) await cache.delete(keys[i]);
}
