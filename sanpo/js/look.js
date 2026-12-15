// 地図の部品（デザイン案の dev/design/shared/look.js から本番へ移したもの）。
// - 見晴らしのタイルの色を、ブラウザの中で塗り替える（タイルを作り直さずに案ごとの色を試すため）
// - 国土地理院の標高タイルを MapLibre の terrarium に読み替える（陰影・立体用）
// - 範囲の外を沈める覆い、円、候補のルートを辺ごとに分ける など

export const VIEWMAP = new URL('../data/viewmap/', import.meta.url).href;
export const AREA_DATA = new URL('../data/areas/', import.meta.url).href;
export const JS = new URL('./', import.meta.url).href;
export const TOKYO_BOUNDS = [[139.2079, 35.5013], [139.9180, 35.8177]];
export const VIEWMAP_ZOOM = { min: 8, max: 16 };

// ---------------------------------------------------------------- 見晴らしのタイルの塗り替え

// pipeline/make_viewmap_tiles.py の 64 段の色（暗い紫＝狭い → 薄い黄＝開けた）
const SRC_STOPS = [[0, [40, 40, 90]], [0.35, [150, 50, 110]], [0.65, [240, 120, 60]], [1, [255, 236, 160]]];
const LEVELS = 64;
const SRC = (() => {
  const out = [];
  for (let i = 0; i < LEVELS; i++) {
    const t = i / (LEVELS - 1);
    let c = [0, 0, 0];
    for (let k = 0; k < SRC_STOPS.length - 1; k++) {
      const [a, ca] = SRC_STOPS[k];
      const [b, cb] = SRC_STOPS[k + 1];
      if (t >= a && t <= b) c = ca.map((v, j) => Math.trunc(v + ((t - a) / (b - a)) * (cb[j] - v)));
    }
    out.push(c);
  }
  return out;
})();
const levelCache = new Map();
function levelOf(r, g, b) {
  const key = (r << 16) | (g << 8) | b;
  let lv = levelCache.get(key);
  if (lv !== undefined) return lv;
  let best = Infinity;
  for (let i = 0; i < LEVELS; i++) {
    const [R, G, B] = SRC[i];
    const d = (R - r) ** 2 + (G - g) ** 2 + (B - b) ** 2;
    if (d < best) { best = d; lv = i; }
  }
  levelCache.set(key, lv);
  return lv;
}

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
/** stops: ['#hex', ...]（等間隔）。alpha: [狭い端, 開けた端]（0〜1） */
function makeLUT(stops, alpha = [1, 1], gamma = 1) {
  const cs = stops.map(hex);
  const lut = new Uint8ClampedArray(LEVELS * 4);
  for (let i = 0; i < LEVELS; i++) {
    const t = i / (LEVELS - 1);
    const f = t * (cs.length - 1);
    const k = Math.min(cs.length - 2, Math.floor(f));
    const u = f - k;
    for (let j = 0; j < 3; j++) lut[i * 4 + j] = cs[k][j] + u * (cs[k + 1][j] - cs[k][j]);
    lut[i * 4 + 3] = 255 * (alpha[0] + t ** gamma * (alpha[1] - alpha[0])); // gamma > 1 で暗い（狭い）点ほど早く透ける
  }
  return lut;
}

let blank = null;
async function blankTile() {
  if (!blank) blank = await createImageBitmap(new ImageData(256, 256));
  return blank;
}

/** name:// の protocol で、見晴らしのタイルを stops の色に塗り替えて返す */
export function registerViewmapRecolor(name, stops, alpha, gamma) {
  // gamma は数か、ズームを受けて数を返す関数（引いた縮尺ほど暗い点を強く透かす、など）
  const gammaAt = typeof gamma === 'function' ? gamma : () => gamma;
  const luts = new Map();
  const lutAt = (z) => {
    const g = gammaAt(z);
    if (!luts.has(g)) luts.set(g, makeLUT(stops, alpha, g));
    return luts.get(g);
  };
  maplibregl.addProtocol(name, async (params, abort) => {
    const [z, x, y] = params.url.replace(`${name}://`, '').split('/').map(Number);
    let res;
    try {
      res = await fetch(`${VIEWMAP}${z}/${x}/${y}.png`, { signal: abort?.signal });
    } catch (e) {
      return { data: await blankTile() };
    }
    if (!res.ok) return { data: await blankTile() };
    const bmp = await createImageBitmap(await res.blob());
    const cv = new OffscreenCanvas(bmp.width, bmp.height);
    const cx = cv.getContext('2d', { willReadFrequently: true });
    cx.drawImage(bmp, 0, 0);
    const img = cx.getImageData(0, 0, bmp.width, bmp.height);
    const d = img.data;
    const lut = lutAt(z);
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] === 0) continue;
      const lv = levelOf(d[i], d[i + 1], d[i + 2]) * 4;
      d[i] = lut[lv];
      d[i + 1] = lut[lv + 1];
      d[i + 2] = lut[lv + 2];
      d[i + 3] = (lut[lv + 3] * d[i + 3]) / 255;
    }
    return { data: await createImageBitmap(img) };
  });
  return `${name}://{z}/{x}/{y}`;
}

/** 凡例用の CSS の linear-gradient */
export const gradientCSS = (stops) => `linear-gradient(90deg, ${stops.join(', ')})`;
/** 0〜100 の順位の色（候補の見晴らしの点数の色見本に使う） */
export function rampColor(stops, v) {
  const cs = stops.map(hex);
  const t = Math.max(0, Math.min(1, (v ?? 0) / 100));
  const f = t * (cs.length - 1);
  const k = Math.min(cs.length - 2, Math.floor(f));
  const u = f - k;
  const c = cs[k].map((a, j) => Math.round(a + u * (cs[k + 1][j] - a)));
  return `rgb(${c.join(',')})`;
}

// ---------------------------------------------------------------- 標高（国土地理院 dem_png → terrarium）

const DEM = 'https://cyberjapandata.gsi.go.jp/xyz/dem_png';
export function registerDem(name = 'designdem') {
  maplibregl.addProtocol(name, async (params, abort) => {
    const [z, x, y] = params.url.replace(`${name}://`, '').split('/').map(Number);
    const out = new ImageData(256, 256);
    const o = out.data;
    try {
      const res = await fetch(`${DEM}/${z}/${x}/${y}.png`, { signal: abort?.signal });
      if (res.ok) {
        const bmp = await createImageBitmap(await res.blob());
        const cv = new OffscreenCanvas(256, 256);
        const cx = cv.getContext('2d', { willReadFrequently: true });
        cx.drawImage(bmp, 0, 0);
        const d = cx.getImageData(0, 0, 256, 256).data;
        for (let i = 0; i < d.length; i += 4) {
          const v = d[i] * 65536 + d[i + 1] * 256 + d[i + 2];
          let h = 0;
          if (v < 8388608) h = v * 0.01;
          else if (v > 8388608) h = (v - 16777216) * 0.01;
          const t = h + 32768;
          const r = Math.floor(t / 256);
          o[i] = r;
          o[i + 1] = Math.floor(t) - r * 256;
          o[i + 2] = Math.floor((t - Math.floor(t)) * 256);
          o[i + 3] = 255;
        }
      } else {
        for (let i = 0; i < o.length; i += 4) { o[i] = 128; o[i + 3] = 255; }
      }
    } catch (e) {
      for (let i = 0; i < o.length; i += 4) { o[i] = 128; o[i + 3] = 255; }
    }
    return { data: await createImageBitmap(out) };
  });
  return `${name}://{z}/{x}/{y}`;
}

// ---------------------------------------------------------------- 幾何

export function circle([lon, lat], km, n = 96) {
  const dLat = km / 110.574;
  const dLon = km / (111.32 * Math.cos((lat * Math.PI) / 180));
  const ring = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return ring;
}

export function areaBounds(area) {
  const ring = circle(area.center, area.radiusKm, 32);
  const lons = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  return [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
}

/** 範囲（円）の外を覆う多角形。area が null なら東京都の外を覆わない（空） */
export function outsideMask(area) {
  if (!area) return { type: 'FeatureCollection', features: [] };
  const world = [[-180, -85], [180, -85], [180, 85], [-180, 85], [-180, -85]];
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [world, circle(area.center, area.radiusKm).reverse()] } };
}

export function bboxOf(coords) {
  const xs = coords.map((p) => p[0]);
  const ys = coords.map((p) => p[1]);
  return [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]];
}

export const EMPTY = { type: 'FeatureCollection', features: [] };

/** 候補のルートを辺ごとの線に分ける（辺の見通しの順位つき）。json は data/areas/<id>.json */
export function routeEdges(json, route) {
  if (!json || !route?.edgeIds) return EMPTY;
  const N = json.nodes;
  return {
    type: 'FeatureCollection',
    features: route.edgeIds.map((e) => {
      const [u, v, , , rank, shape] = json.edges[e];
      return {
        type: 'Feature', properties: { rank: rank ?? -1 },
        geometry: { type: 'LineString', coordinates: [N[u], ...(shape || []), N[v]] },
      };
    }),
  };
}

/** ルートの上で、出発地点から最も遠い点（候補の札を置く所） */
export function farthestPoint(route) {
  const s = route.coords[0];
  const k = Math.cos((s[1] * Math.PI) / 180);
  let best = s;
  let bd = -1;
  for (const p of route.coords) {
    const d = ((p[0] - s[0]) * k) ** 2 + (p[1] - s[1]) ** 2;
    if (d > bd) { bd = d; best = p; }
  }
  return best;
}
