// 3D の再生（担当5）
//
//   import { startReplay } from './replay.js';
//   const r = startReplay(map, { coords, times, photos, exaggeration, onStop });
//   r.stop();   // 2D の視点に戻し、足した層・源・画面の部品を外す
//
// - coords: [[lon, lat], ...]  たどる線
// - times:  coords と同じ長さの時刻（ms の数・Date・ISO 文字列）。歩いた記録なら渡す。無くてよい
// - photos: File の配列。EXIF の位置（無ければ撮影時刻と times）で線の上の点を決め、そこで少し止まって見せる。
//           どちらも無い写真（ストリートビューの画像など）は、再生の前に上から見た地図で、撮った所を線の上でタップして置く。
//           写真はブラウザの中で読むだけで、どこにも送らない
// - exaggeration: 高さの強調の倍率。省くと、線の上の標高差から決める（平らな所ほど大きく、1.5〜3倍。8倍では地形が壁のように見えた）
// - colors: { done, rest } 線の色（たどった所・まだの所）。省くと下の既定の色
// - onStop: 止めたとき（■ を押したときも）に呼ばれる
//
// 地形は国土地理院の標高タイル（dem5a_png z15、無い所は dem_png z14 で埋める）。
// 地理院の符号化を、MapLibre が読める terrarium の符号化に読み替える（gsidem:// の protocol）。
// maplibre-gl@4.7.1 を <script> で読み、window.maplibregl があること。

const DEM10 = 'https://cyberjapandata.gsi.go.jp/xyz/dem_png'; // z ≤ 14、10m メッシュ
const DEM5A = 'https://cyberjapandata.gsi.go.jp/xyz/dem5a_png'; // z 15、5m メッシュ（航空レーザ）
const PROTOCOL = 'gsidem';
const EXIFR_URL = 'https://cdn.jsdelivr.net/npm/exifr@7.1.3/dist/full.esm.mjs';
const ATTRIBUTION = '出典：国土地理院';

const ID = {
  terrain: 'replay-dem-terrain',
  shade: 'replay-dem-shade',
  hillshade: 'replay-hillshade',
  route: 'replay-route',
  casing: 'replay-route-casing',
  line: 'replay-route-line',
};

let COLOR_DONE = '#d9480f'; // たどった所（opts.colors で変えられる）
let COLOR_REST = '#56606a'; // まだの所
const PITCH = 62;
const PHOTO_SEC = 2.6;

// ---------------------------------------------------------------- 標高タイル

const tileCache = new Map(); // 'z/x/y' -> Promise<Float32Array | null>（NaN は無効）
const CACHE_MAX = 300;

let decodeCanvas = null;
function decodeContext() {
  if (!decodeCanvas) {
    decodeCanvas = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(256, 256)
      : Object.assign(document.createElement('canvas'), { width: 256, height: 256 });
  }
  return decodeCanvas.getContext('2d', { willReadFrequently: true });
}

// 地理院の PNG → 標高(m) の配列。x = 2^16R + 2^8G + B、x < 2^23 なら 0.01x、x = 2^23 は無効、x > 2^23 なら 0.01(x − 2^24)
async function fetchGsi(url) {
  const res = await fetch(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`DEM ${res.status} ${url}`);
  const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  const ctx = decodeContext();
  ctx.clearRect(0, 0, 256, 256);
  ctx.drawImage(bmp, 0, 0, 256, 256);
  bmp.close?.();
  const px = ctx.getImageData(0, 0, 256, 256).data;
  const h = new Float32Array(256 * 256);
  for (let i = 0; i < h.length; i++) {
    const x = px[i * 4] * 65536 + px[i * 4 + 1] * 256 + px[i * 4 + 2];
    h[i] = x < 8388608 ? x * 0.01 : x === 8388608 ? NaN : (x - 16777216) * 0.01;
  }
  return h;
}

function cached(key, fn) {
  if (!tileCache.has(key)) {
    const p = fn().catch((e) => { tileCache.delete(key); throw e; });
    tileCache.set(key, p);
    if (tileCache.size > CACHE_MAX) tileCache.delete(tileCache.keys().next().value);
  }
  return tileCache.get(key);
}

// z ≤ 14 は 10m メッシュ。z 15 は 5m メッシュを使い、無効の画素は親の 10m メッシュで埋める
function tileHeights(z, x, y) {
  if (z <= 14) return cached(`${z}/${x}/${y}`, () => fetchGsi(`${DEM10}/${z}/${x}/${y}.png`));
  return cached(`5a/${z}/${x}/${y}`, async () => {
    const fine = await fetchGsi(`${DEM5A}/${z}/${x}/${y}.png`);
    if (fine && !fine.some(Number.isNaN)) return fine;
    const parent = await tileHeights(14, x >> 1, y >> 1);
    if (!parent) return fine;
    const out = fine || new Float32Array(256 * 256).fill(NaN);
    const ox = (x & 1) * 128;
    const oy = (y & 1) * 128;
    for (let j = 0; j < 256; j++) {
      for (let i = 0; i < 256; i++) {
        const k = j * 256 + i;
        if (Number.isNaN(out[k])) out[k] = parent[(oy + (j >> 1)) * 256 + ox + (i >> 1)];
      }
    }
    return out;
  });
}

// 標高(m) → terrarium の画素。無効（海など）は 0m
function toTerrarium(h) {
  const img = new ImageData(256, 256);
  const d = img.data;
  for (let i = 0; i < h.length; i++) {
    const v = (Number.isNaN(h[i]) ? 0 : h[i]) + 32768;
    const r = Math.floor(v / 256);
    const g = Math.floor(v) - r * 256;
    d[i * 4] = r;
    d[i * 4 + 1] = g;
    d[i * 4 + 2] = Math.floor((v - Math.floor(v)) * 256);
    d[i * 4 + 3] = 255;
  }
  return img;
}

function registerProtocol(maplibregl) {
  if (registerProtocol.done) return;
  maplibregl.addProtocol(PROTOCOL, async (params) => {
    const [z, x, y] = params.url.replace(`${PROTOCOL}://`, '').split('/').map(Number);
    const h = await tileHeights(z, x, y);
    const img = toTerrarium(h || new Float32Array(256 * 256));
    return { data: await createImageBitmap(img) };
  });
  registerProtocol.done = true;
}

function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = ((lon + 180) / 360) * n;
  const s = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  return [x, y];
}

async function elevationAt(lon, lat, z = 14) {
  const [fx, fy] = lonLatToTile(lon, lat, z);
  const h = await tileHeights(z, Math.floor(fx), Math.floor(fy));
  if (!h) return NaN;
  const i = Math.min(255, Math.floor((fx % 1) * 256));
  const j = Math.min(255, Math.floor((fy % 1) * 256));
  return h[j * 256 + i];
}

// 線の上の標高差から強調の倍率を決める。標高差 Δ(m) が、見た目で約 TARGET m の起伏になるように。
// 強すぎると手前の丘で線が隠れるので控えめに。聖蹟桜ヶ丘の確かめのルート（Δ≈50m）で約 2.4倍、有明（Δ≈3m）で上限の 8倍
export async function suggestExaggeration(coords, { target = 120, min = 1.5, max = 3 } = {}) {
  const line = makeLine(coords);
  const n = Math.min(200, Math.max(2, Math.ceil(line.length / 25)));
  const hs = [];
  for (let k = 0; k <= n; k++) {
    const [lon, lat] = line.pointAt((line.length * k) / n);
    const v = await elevationAt(lon, lat).catch(() => NaN);
    if (Number.isFinite(v)) hs.push(v);
  }
  if (hs.length < 2) return 3;
  hs.sort((a, b) => a - b);
  const range = hs[Math.floor(hs.length * 0.95)] - hs[Math.floor(hs.length * 0.05)];
  return Math.round(Math.min(max, Math.max(min, target / Math.max(range, 1))) * 10) / 10;
}

// ---------------------------------------------------------------- 線の計算

function makeLine(coords) {
  const pts = coords.map((c) => [Number(c[0]), Number(c[1])]);
  const lat0 = pts[0][1];
  const kx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const ky = 110540;
  const xy = pts.map(([lon, lat]) => [lon * kx, lat * ky]);
  const cum = [0];
  for (let i = 1; i < xy.length; i++) cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  const length = cum[cum.length - 1];

  function seg(d) {
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid; else hi = mid;
    }
    return lo;
  }
  function pointAt(d) {
    d = Math.max(0, Math.min(length, d));
    const i = seg(d);
    const L = cum[i + 1] - cum[i] || 1;
    const t = (d - cum[i]) / L;
    const a = pts[i];
    const b = pts[Math.min(i + 1, pts.length - 1)];
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  // 線の上で、点に近く（times があれば時刻の位置 dHint にも近い）所の、始点からの距離
  function locate([lon, lat], dHint = null) {
    const p = [lon * kx, lat * ky];
    let best = { d: 0, dist: Infinity, cost: Infinity };
    for (let i = 0; i < xy.length - 1; i++) {
      const a = xy[i];
      const b = xy[i + 1];
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      const L2 = vx * vx + vy * vy;
      const t = L2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2)) : 0;
      const dist = Math.hypot(a[0] + vx * t - p[0], a[1] + vy * t - p[1]);
      const d = cum[i] + Math.sqrt(L2) * t;
      const cost = dist + (dHint == null ? 0 : 0.1 * Math.abs(d - dHint));
      if (cost < best.cost) best = { d, dist, cost };
    }
    return best;
  }
  return { pts, cum, length, pointAt, locate };
}

function bearingDeg(a, b) {
  const k = Math.cos((a[1] * Math.PI) / 180);
  return (Math.atan2((b[0] - a[0]) * k, b[1] - a[1]) * 180) / Math.PI;
}

function angleDiff(a, b) {
  return ((((b - a) % 360) + 540) % 360) - 180;
}

function toMs(t) {
  if (t == null) return NaN;
  if (typeof t === 'number') return t;
  return new Date(t).getTime();
}

// 時刻 → 始点からの距離（times の範囲から 10 分以上外れたら null）
function timeToDistance(line, times, t) {
  if (!times || times.length !== line.pts.length || !Number.isFinite(t)) return null;
  const ms = times.map(toMs);
  if (!ms.every(Number.isFinite)) return null;
  if (t < ms[0] - 600000 || t > ms[ms.length - 1] + 600000) return null;
  if (t <= ms[0]) return 0;
  if (t >= ms[ms.length - 1]) return line.length;
  let lo = 0;
  let hi = ms.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (ms[mid] <= t) lo = mid; else hi = mid;
  }
  const f = ms[hi] > ms[lo] ? (t - ms[lo]) / (ms[hi] - ms[lo]) : 0;
  return line.cum[lo] + (line.cum[hi] - line.cum[lo]) * f;
}

// 加速 → 一定 → 減速 の進み方（u, 返り値とも 0〜1）
function trapezoid(u, a) {
  const v = 1 / (1 - a);
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  if (u < a) return (v * u * u) / (2 * a);
  if (u > 1 - a) return 1 - (v * (1 - u) * (1 - u)) / (2 * a);
  return v * (a / 2 + u - a);
}

// ---------------------------------------------------------------- 写真

async function readPhotos(files, line, times) {
  if (!files || !files.length) return [];
  let exifr = null;
  try {
    exifr = (await import(EXIFR_URL)).default;
  } catch (e) {
    console.warn('[replay] exifr を読めない', e);
    return [];
  }
  const out = [];
  for (const file of files) {
    let meta = null;
    try {
      meta = await exifr.parse(file, { gps: true, exif: true, ifd0: true, xmp: false, icc: false, iptc: false, jfif: false });
    } catch (e) {
      console.warn('[replay] EXIF を読めない', file.name, e);
    }
    const t = photoTime(meta);
    const dTime = timeToDistance(line, times, t);
    let d = null;
    const lon = meta?.longitude;
    const lat = meta?.latitude;
    if (Number.isFinite(lon) && Number.isFinite(lat)) {
      const hit = line.locate([lon, lat], dTime);
      if (hit.dist <= 200) d = hit.d;
    }
    if (d == null) d = dTime; // それでも null なら、再生の前にタップで置く
    const src = await displayUrl(file, exifr);
    if (!src) {
      console.info('[replay] 表示できない写真', file.name);
      continue;
    }
    out.push({ d, t, src, name: file.name });
  }
  return out;
}

// 撮影時刻（ms）。exifr は端末の時間帯で Date にするので、OffsetTimeOriginal があれば読み替える
function photoTime(meta) {
  const dt = meta?.DateTimeOriginal || meta?.CreateDate || meta?.DateTime;
  if (!(dt instanceof Date) || Number.isNaN(dt.getTime())) return NaN;
  const off = meta.OffsetTimeOriginal || meta.OffsetTime;
  const m = typeof off === 'string' && off.match(/^([+-])(\d\d):?(\d\d)$/);
  if (!m) return dt.getTime();
  const min = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  const wall = Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate(), dt.getHours(), dt.getMinutes(), dt.getSeconds());
  return wall - min * 60000;
}

// そのまま表示できればその URL。できなければ（Chrome の HEIC など）EXIF の中の小さい JPEG
async function displayUrl(file, exifr) {
  const url = URL.createObjectURL(file);
  if (await canShow(url)) return url;
  URL.revokeObjectURL(url);
  try {
    const thumb = await exifr.thumbnailUrl(file);
    if (thumb && (await canShow(thumb))) return thumb;
    if (thumb) URL.revokeObjectURL(thumb);
  } catch { /* 小さい JPEG が無い */ }
  return null;
}

function canShow(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img.naturalWidth > 0);
    img.onerror = () => resolve(false);
    img.src = url;
  });
}

// ---------------------------------------------------------------- 画面の部品

function el(tag, style, props = {}) {
  const e = document.createElement(tag);
  Object.assign(e.style, style);
  Object.assign(e, props);
  return e;
}

function buildUi(container) {
  const root = el('div', {
    position: 'absolute', inset: '0', pointerEvents: 'none', zIndex: '5',
    fontFamily: 'system-ui, -apple-system, sans-serif',
  }, { className: 'replay-ui' });

  const bar = el('div', {
    position: 'absolute', left: '50%', bottom: 'calc(28px + env(safe-area-inset-bottom, 0px))',
    transform: 'translateX(-50%)', display: 'flex', alignItems: 'center', gap: '10px',
    padding: '6px 10px', background: 'rgba(255,255,255,0.92)', borderRadius: '22px',
    boxShadow: '0 1px 4px rgba(0,0,0,0.25)', pointerEvents: 'auto',
  });
  const btnStyle = {
    width: '36px', height: '36px', border: 'none', borderRadius: '18px', background: 'transparent',
    color: '#222', fontSize: '16px', lineHeight: '36px', padding: '0', cursor: 'pointer',
  };
  const playBtn = el('button', btnStyle, { type: 'button', className: 'replay-play' });
  const track = el('div', { width: '120px', height: '3px', background: '#ccc', borderRadius: '2px', overflow: 'hidden' });
  const fill = el('div', { width: '0%', height: '100%', background: '#444' });
  track.append(fill);
  const stopBtn = el('button', btnStyle, { type: 'button', className: 'replay-stop', textContent: '■', title: '終わる' });
  stopBtn.setAttribute('aria-label', '終わる');
  bar.append(playBtn, track, stopBtn);

  // 写真と、撮った所をつなぐ線
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  Object.assign(svg.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', opacity: '0', transition: 'opacity 0.3s' });
  const link = document.createElementNS('http://www.w3.org/2000/svg', 'line');
  link.setAttribute('stroke', '#ffffff');
  link.setAttribute('stroke-width', '2');
  link.setAttribute('stroke-linecap', 'round');
  svg.append(link);

  // 置く手順の案内（再生の棒の代わりに出す）
  const hint = el('div', {
    position: 'absolute', left: '50%', bottom: 'calc(28px + env(safe-area-inset-bottom, 0px))',
    transform: 'translateX(-50%)', display: 'none', alignItems: 'center', gap: '12px', whiteSpace: 'nowrap',
    padding: '8px 8px 8px 16px', background: 'rgba(255,255,255,0.94)', color: '#222', borderRadius: '22px',
    boxShadow: '0 1px 4px rgba(0,0,0,0.25)', pointerEvents: 'auto', fontSize: '14px',
  });
  const hintText = el('span', {});
  const skipBtn = el('button', {
    border: 'none', borderRadius: '16px', background: '#eee', color: '#222', fontSize: '13px',
    padding: '6px 12px', cursor: 'pointer',
  }, { type: 'button', textContent: '置かない' });
  hint.append(hintText, skipBtn);

  const photo = el('div', {
    position: 'absolute', left: '50%', top: 'calc(9% + env(safe-area-inset-top, 0px))', transform: 'translateX(-50%) scale(0.96)', transformOrigin: '50% 0',
    opacity: '0', transition: 'opacity 0.3s, transform 0.3s', pointerEvents: 'none',
    background: '#fff', padding: '5px', borderRadius: '4px', boxShadow: '0 2px 12px rgba(0,0,0,0.35)',
  }, { className: 'replay-photo' });
  const img = el('img', { display: 'block', maxWidth: 'min(88vw, 720px)', maxHeight: '46vh', borderRadius: '2px' }, { alt: '' });
  photo.append(img);

  root.append(svg, photo, bar, hint);
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  container.append(root);

  return {
    root,
    setPlaying(state) {
      // state: 'playing' | 'paused' | 'done'
      playBtn.textContent = state === 'playing' ? '❚❚' : state === 'done' ? '↺' : '▶';
      const label = state === 'playing' ? '一時停止' : state === 'done' ? 'もう一度' : '再生';
      playBtn.title = label;
      playBtn.setAttribute('aria-label', label);
    },
    setProgress(p) { fill.style.width = `${(p * 100).toFixed(1)}%`; },
    showPhoto(src, { small = false } = {}) {
      img.style.maxHeight = small ? '26vh' : '46vh';
      if (src) img.src = src;
      if (!src) svg.style.opacity = '0';
      photo.style.opacity = src ? '1' : '0';
      photo.style.transform = `translateX(-50%) scale(${src ? 1 : 0.96})`;
      photo.dataset.shown = src ? '1' : '';
    },
    // 写真の下の辺の真ん中から、画面の点 pt（地図の容器の中の座標）へ線を引く。r は点の手前で止める長さ
    link(pt, r = 0) {
      if (!pt || photo.style.opacity !== '1') { svg.style.opacity = '0'; return; }
      const box = root.getBoundingClientRect();
      const c = photo.getBoundingClientRect();
      const x1 = c.left + c.width / 2 - box.left;
      const y1 = c.bottom - box.top;
      const L = Math.hypot(pt.x - x1, pt.y - y1);
      if (L <= r + 4) { svg.style.opacity = '0'; return; }
      const k = (L - r) / L;
      link.setAttribute('x1', x1); link.setAttribute('y1', y1);
      link.setAttribute('x2', x1 + (pt.x - x1) * k); link.setAttribute('y2', y1 + (pt.y - y1) * k);
      svg.style.opacity = '1';
    },
    cardBottom() { return photo.getBoundingClientRect().bottom - root.getBoundingClientRect().top; },
    // 置く手順のあいだは再生の棒を隠して案内を出す。text が null なら戻す
    hint(text, onSkip) {
      hint.style.display = text ? 'flex' : 'none';
      bar.style.display = text ? 'none' : 'flex';
      hintText.textContent = text || '';
      skipBtn.onclick = onSkip || null;
    },
    onPlay(fn) { playBtn.onclick = fn; },
    onStop(fn) { stopBtn.onclick = fn; },
  };
}

function dotMarker(maplibregl, lngLat, { size, fill, border }) {
  const e = el('div', {
    width: `${size}px`, height: `${size}px`, borderRadius: '50%', background: fill,
    border: `2px solid ${border}`, boxSizing: 'border-box', boxShadow: '0 0 2px rgba(0,0,0,0.4)',
  });
  return new maplibregl.Marker({ element: e }).setLngLat(lngLat);
}

// 撮った所に置く写真の丸。外の要素は MapLibre が動かすので、大きくするのは中の要素
function photoMarker(maplibregl, lngLat, src) {
  const outer = el('div', { width: '30px', height: '30px' });
  const inner = el('div', {
    width: '100%', height: '100%', borderRadius: '50%', border: '2px solid #fff', boxSizing: 'border-box',
    background: `#333 url("${src}") center / cover no-repeat`, boxShadow: '0 1px 4px rgba(0,0,0,0.5)',
    transition: 'transform 0.3s',
  });
  outer.append(inner);
  const m = new maplibregl.Marker({ element: outer }).setLngLat(lngLat);
  m.setActive = (on) => {
    inner.style.transform = on ? 'scale(1.8)' : 'scale(1)';
    outer.style.zIndex = on ? '3' : '';
  };
  return m;
}

// ---------------------------------------------------------------- 再生

export function startReplay(map, opts = {}) {
  const maplibregl = opts.maplibregl || globalThis.maplibregl;
  const coords = (opts.coords || []).filter((c) => Number.isFinite(+c[0]) && Number.isFinite(+c[1]));
  let stopped = false;
  let raf = 0;
  const info = {}; // 確かめ用：倍率・写真の数など
  let ui = null;
  const markers = [];
  const urls = [];
  const handlers = ['dragPan', 'dragRotate', 'scrollZoom', 'touchZoomRotate', 'touchPitch', 'keyboard', 'doubleClickZoom', 'boxZoom'];
  const saved = {
    center: map.getCenter(), zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch(), padding: map.getPadding(),
    maxPitch: map.getMaxPitch(), terrain: map.getTerrain ? map.getTerrain() : null,
    sky: map.getSky ? map.getSky() : undefined,
    enabled: Object.fromEntries(handlers.map((h) => [h, map[h]?.isEnabled?.() ?? null])),
  };

  function setInteractive(on) {
    for (const h of handlers) {
      if (!map[h] || saved.enabled[h] === false) continue;
      if (on) map[h].enable(); else map[h].disable();
    }
  }

  let cancelPlacing = null; // 置く手順の途中なら、その待ちを解く

  function stop() {
    if (stopped) return;
    stopped = true;
    cancelPlacing?.();
    cancelAnimationFrame(raf);
    map.stop();
    ui?.root.remove();
    markers.forEach((m) => m.remove());
    urls.forEach((u) => URL.revokeObjectURL(u));
    if (map.getStyle()) {
      for (const id of [ID.line, ID.casing, ID.hillshade]) if (map.getLayer(id)) map.removeLayer(id);
      map.setTerrain(saved.terrain || null);
      map.setSky?.(saved.sky);
      for (const id of [ID.route, ID.terrain, ID.shade]) if (map.getSource(id)) map.removeSource(id);
    }
    for (const h of handlers) {
      if (!map[h] || saved.enabled[h] == null) continue;
      if (saved.enabled[h]) map[h].enable(); else map[h].disable();
    }
    map.setMaxPitch(saved.maxPitch);
    map.easeTo({ center: saved.center, zoom: saved.zoom, bearing: saved.bearing, pitch: saved.pitch, padding: saved.padding, duration: 1200 });
    opts.onStop?.();
  }

  const ready = (async () => {
    if (!maplibregl) throw new Error('window.maplibregl が無い');
    if (coords.length < 2) throw new Error('coords が2点未満');
    if (opts.colors?.done) COLOR_DONE = opts.colors.done;
    if (opts.colors?.rest) COLOR_REST = opts.colors.rest;
    registerProtocol(maplibregl);
    await styleReady(map);
    const line = makeLine(coords);

    // 写真と倍率は並べて読む
    const [photos, exaggeration] = await Promise.all([
      readPhotos(opts.photos, line, opts.times),
      Number.isFinite(opts.exaggeration) ? opts.exaggeration : suggestExaggeration(coords).catch(() => 3),
    ]);
    if (stopped) { photos.forEach((p) => URL.revokeObjectURL(p.src)); return; }
    photos.forEach((p) => urls.push(p.src));

    // 地形・陰影・線
    const dem = { type: 'raster-dem', tiles: [`${PROTOCOL}://{z}/{x}/{y}`], tileSize: 256, minzoom: 1, maxzoom: 15, encoding: 'terrarium', attribution: ATTRIBUTION };
    map.addSource(ID.terrain, { ...dem });
    map.addSource(ID.shade, { ...dem });
    const firstOverlay = map.getStyle().layers.find((l) => l.type !== 'background' && l.type !== 'raster');
    map.addLayer({
      id: ID.hillshade, type: 'hillshade', source: ID.shade,
      paint: {
        'hillshade-exaggeration': Math.min(0.75, 0.35 + exaggeration * 0.05),
        'hillshade-shadow-color': '#4a4f55', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#6b7077',
        'hillshade-illumination-direction': 315,
      },
    }, firstOverlay?.id);
    map.setTerrain({ source: ID.terrain, exaggeration });
    // 遠くを白くかすませて、手前と奥を分かりやすくする
    map.setSky?.({
      'sky-color': '#e9eef2', 'horizon-color': '#ffffff', 'fog-color': '#ffffff',
      'fog-ground-blend': 0.35, 'horizon-fog-blend': 0.6, 'sky-horizon-blend': 0.8, 'atmosphere-blend': 0,
    });
    map.addSource(ID.route, {
      type: 'geojson', lineMetrics: true,
      data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: line.pts } },
    });
    map.addLayer({ id: ID.casing, type: 'line', source: ID.route, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 9 } });
    map.addLayer({ id: ID.line, type: 'line', source: ID.route, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-width': 5, 'line-gradient': gradient(0) } });
    map.setMaxPitch(Math.max(saved.maxPitch, 75));

    ui = buildUi(map.getContainer());
    const addPhotoMarker = (p) => {
      p.marker = photoMarker(maplibregl, line.pointAt(p.d), p.src).addTo(map);
      markers.push(p.marker);
    };
    photos.filter((p) => p.d != null).forEach(addPhotoMarker);

    // 位置の分からない写真は、上から見た地図で撮った所をタップして置く（線のいちばん近い所に寄せる）
    const unplaced = photos.filter((p) => p.d == null);
    if (unplaced.length) {
      const bounds = line.pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(line.pts[0], line.pts[0]));
      for (const [i, p] of unplaced.entries()) {
        ui.showPhoto(p.src, { small: true });
        ui.hint(`撮った所を線の上でタップ（${i + 1}/${unplaced.length}）`);
        await new Promise((r) => setTimeout(r, 350)); // 写真の大きさが決まってから地図を合わせる
        if (i === 0) {
          const top = Math.round(ui.cardBottom() + 30);
          const cam = map.cameraForBounds(bounds, { padding: { top, bottom: 110, left: 40, right: 40 } });
          if (cam) map.easeTo({ center: cam.center, zoom: cam.zoom, bearing: 0, pitch: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 900 });
        }
        p.d = await new Promise((resolve) => {
          const done = (d) => {
            map.off('click', onClick);
            map.off('move', onMove);
            cancelPlacing = null;
            resolve(d);
          };
          const onClick = (e) => done(line.locate([e.lngLat.lng, e.lngLat.lat]).d);
          const onMove = () => ui.link(null);
          map.on('click', onClick);
          map.on('move', onMove);
          ui.hint(`撮った所を線の上でタップ（${i + 1}/${unplaced.length}）`, () => done(null));
          cancelPlacing = () => done(null);
        });
        if (stopped) return;
        if (p.d != null) {
          addPhotoMarker(p);
          ui.link(map.project(line.pointAt(p.d)), 22);
          await new Promise((r) => setTimeout(r, 700)); // 置いた所を少し見せる
        }
      }
      ui.hint(null);
      ui.showPhoto(null);
    }
    photos.splice(0, photos.length, ...photos.filter((p) => p.d != null).sort((a, b) => a.d - b.d));
    Object.assign(info, { exaggeration, lengthM: Math.round(line.length), photos: photos.map((p) => ({ name: p.name, d: Math.round(p.d) })) });

    const me = dotMarker(maplibregl, line.pts[0], { size: 16, fill: COLOR_DONE, border: '#fff' }).addTo(map);
    markers.push(me);

    // 進み方：写真の点で区切り、区間ごとに加速・減速する。動く時間は距離で 30〜50 秒（写真で止まる分は別）
    const km = line.length / 1000;
    const moveSec = Math.min(50, Math.max(30, 20 + 7 * km));
    const cuts = [0, ...photos.map((p) => p.d), line.length];
    const segs = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const len = cuts[i + 1] - cuts[i];
      const sec = len > 0 ? Math.max(1.5, (moveSec * len) / line.length) : 0;
      segs.push({ from: cuts[i], to: cuts[i + 1], sec, ramp: sec ? Math.min(0.4, 1.2 / sec) : 0 });
    }

    const rect = map.getContainer().getBoundingClientRect();
    const zoom = Math.min(16.5, Math.max(14.8, 15.6 + Math.log2(Math.min(rect.width, rect.height) / 600)));
    const heading = (d) => bearingDeg(line.pointAt(d - 30), line.pointAt(d + 90));

    let state = 'paused';
    let seg = 0;
    let segT = 0;
    let photoT = -1;
    let d = 0;
    let bearing = heading(0);
    let last = 0;

    // 今の点を画面の下寄せにして、行く先を広く見せる
    const pad = { top: Math.round(rect.height * 0.3), bottom: 0, left: 0, right: 0 };
    function camera() {
      return { center: line.pointAt(d), zoom, pitch: PITCH, bearing, padding: pad };
    }

    function frame(now) {
      if (stopped || state !== 'playing') return;
      const dt = Math.min(0.1, (now - (last || now)) / 1000);
      last = now;
      const s = segs[seg];
      if (photoT >= 0) {
        photoT += dt;
        if (photoT >= PHOTO_SEC) { photoT = -1; showAt(-1); seg++; segT = 0; }
      } else {
        segT += dt;
        const u = s.sec ? segT / s.sec : 1;
        d = s.from + (s.to - s.from) * trapezoid(u, s.ramp);
        if (u >= 1) {
          d = s.to;
          if (seg < segs.length - 1) { photoT = 0; showAt(seg); } else { finish(); return; }
        }
      }
      const target = heading(d);
      bearing += angleDiff(bearing, target) * (1 - Math.exp(-dt / 1.1));
      map.jumpTo(camera());
      me.setLngLat(line.pointAt(d));
      map.setPaintProperty(ID.line, 'line-gradient', gradient(d / line.length));
      ui.setProgress(d / line.length);
      if (photoT >= 0) ui.link(map.project(line.pointAt(d)), 30);
      raf = requestAnimationFrame(frame);
    }

    // i 枚目の写真を出し、撮った所の丸を大きくする（-1 で戻す）。写真のあいだは今の点を隠して丸を見せる
    let active = -1;
    function showAt(i) {
      if (active >= 0) photos[active].marker?.setActive(false);
      active = i;
      if (i >= 0) photos[i].marker?.setActive(true);
      me.getElement().style.opacity = i >= 0 ? '0' : '1';
      ui.showPhoto(i >= 0 ? photos[i].src : null);
    }

    function play() {
      if (stopped) return;
      if (state === 'done') { showAt(-1); seg = 0; segT = 0; photoT = -1; d = 0; bearing = heading(0); intro().then(play); return; }
      state = 'playing';
      ui.setPlaying(state);
      setInteractive(false);
      last = 0;
      raf = requestAnimationFrame(frame);
    }
    function pause() {
      state = 'paused';
      ui.setPlaying(state);
      cancelAnimationFrame(raf);
      setInteractive(true);
    }
    function finish() {
      state = 'done';
      ui.setPlaying(state);
      ui.setProgress(1);
      map.setPaintProperty(ID.line, 'line-gradient', gradient(1));
      setInteractive(true);
      const b = line.pts.reduce((bb, p) => bb.extend(p), new maplibregl.LngLatBounds(line.pts[0], line.pts[0]));
      const cam = map.cameraForBounds(b, { padding: { top: 70, bottom: 110, left: 40, right: 40 }, bearing });
      if (cam) map.easeTo({ center: cam.center, zoom: cam.zoom - 0.3, bearing, pitch: 50, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 2500 });
    }
    function intro() {
      state = 'paused';
      ui.setPlaying('playing');
      ui.setProgress(0);
      map.setPaintProperty(ID.line, 'line-gradient', gradient(0));
      me.setLngLat(line.pts[0]);
      return new Promise((resolve) => {
        map.once('moveend', resolve);
        map.easeTo({ ...camera(), duration: 2500 });
      }).then(() => waitTiles(map, 2500));
    }

    ui.onPlay(() => (state === 'playing' ? pause() : play()));
    ui.onStop(stop);
    await intro();
    if (stopped) return;
    play();
  })();
  ready.catch((e) => console.error('[replay]', e));

  return { stop, ready, info };
}

// たどった所とまだの所の色。step は MapLibre 4.7 の line-gradient で塗り分けられなかったので、細い幅の interpolate にする
function gradient(p) {
  const e = 0.002;
  const q = Math.min(1 - 2 * e, Math.max(e, p));
  if (p <= 0) return ['interpolate', ['linear'], ['line-progress'], 0, COLOR_REST, 1, COLOR_REST];
  if (p >= 1) return ['interpolate', ['linear'], ['line-progress'], 0, COLOR_DONE, 1, COLOR_DONE];
  return ['interpolate', ['linear'], ['line-progress'], 0, COLOR_DONE, q, COLOR_DONE, q + e, COLOR_REST, 1, COLOR_REST];
}

// isStyleLoaded() はタイルを読んでいる間も false なので、style 自体が読めたかを見る
function styleReady(map) {
  return new Promise((resolve) => {
    const ok = () => map.isStyleLoaded() || map.style?._loaded;
    if (ok()) { resolve(); return; }
    const check = () => { if (ok()) { map.off('styledata', check); map.off('load', check); resolve(); } };
    map.on('styledata', check);
    map.on('load', check);
  });
}

function waitTiles(map, maxMs) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const check = () => {
      if (map.areTilesLoaded() || performance.now() - t0 > maxMs) resolve();
      else setTimeout(check, 100);
    };
    check();
  });
}
