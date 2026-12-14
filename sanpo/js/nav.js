// 現在地・ナビ・歩いた記録（担当4）
// 使い方は CONTRACT.md の「モジュールの約束」。地図（maplibregl.Map）と route（suggestLoops の1本）を受け取る。
// 外部ライブラリには依存しない（maplibregl のグローバルも使わない）。

const SPEED_M_PER_MIN = 80;
const STORE_INDEX = 'sanpo.walks';
const STORE_PREFIX = 'sanpo.walk.';
const ID = 'sanpo-nav'; // 地図の source / layer の接頭辞

// ---------------------------------------------------------------- 幾何

const R_EARTH = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;

export function haversineM([lon1, lat1], [lon2, lat2]) {
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

// 数km の範囲なら平面に近似してよい（誤差は 1% 未満）
function makeProj(lon0, lat0) {
  const ky = (Math.PI / 180) * R_EARTH;
  const kx = ky * Math.cos(rad(lat0));
  return {
    fwd: ([lon, lat]) => [(lon - lon0) * kx, (lat - lat0) * ky],
    inv: ([x, y]) => [lon0 + x / kx, lat0 + y / ky],
  };
}

function prepRoute(coords) {
  const proj = makeProj(coords[0][0], coords[0][1]);
  const pts = coords.map(proj.fwd);
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  return { proj, pts, cum, length: cum[cum.length - 1] };
}

// 点 p（平面座標）に最も近いルート上の位置。lo〜hi（ルートに沿った距離）にかかる区間だけを見る
function locate(R, p, lo = -Infinity, hi = Infinity) {
  let best = { d: Infinity, along: 0 };
  for (let i = 0; i < R.pts.length - 1; i++) {
    if (R.cum[i + 1] < lo || R.cum[i] > hi) continue;
    const [ax, ay] = R.pts[i];
    const [bx, by] = R.pts[i + 1];
    const dx = bx - ax;
    const dy = by - ay;
    const L2 = dx * dx + dy * dy;
    let u = L2 > 0 ? ((p[0] - ax) * dx + (p[1] - ay) * dy) / L2 : 0;
    u = Math.max(0, Math.min(1, u));
    const d = Math.hypot(p[0] - (ax + u * dx), p[1] - (ay + u * dy));
    if (d < best.d) best = { d, along: R.cum[i] + u * (R.cum[i + 1] - R.cum[i]) };
  }
  return best;
}

// ルートに沿った距離 s の位置と、その区間の向き（単位ベクトル）
function pointAt(R, s) {
  s = Math.max(0, Math.min(R.length, s));
  let i = 0;
  while (i < R.cum.length - 2 && R.cum[i + 1] < s) i++;
  const [ax, ay] = R.pts[i];
  const [bx, by] = R.pts[i + 1];
  const seg = R.cum[i + 1] - R.cum[i] || 1;
  const u = (s - R.cum[i]) / seg;
  return { xy: [ax + u * (bx - ax), ay + u * (by - ay)], dir: [(bx - ax) / seg, (by - ay) / seg] };
}

function circlePolygon([lon, lat], radiusM, n = 40) {
  const proj = makeProj(lon, lat);
  const ring = [];
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * 2 * Math.PI;
    ring.push(proj.inv([radiusM * Math.cos(a), radiusM * Math.sin(a)]));
  }
  return { type: 'Polygon', coordinates: [ring] };
}

const round6 = (v) => Math.round(v * 1e6) / 1e6;

// ---------------------------------------------------------------- 保存（localStorage が使えなくても動く）

function storage() {
  try {
    const s = window.localStorage;
    const k = '__sanpo_test__';
    s.setItem(k, '1');
    s.removeItem(k);
    return s;
  } catch {
    return null;
  }
}

function readIndex(s) {
  try {
    const v = JSON.parse(s.getItem(STORE_INDEX) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveWalk(walk) {
  const s = storage();
  if (!s) return false;
  try {
    s.setItem(STORE_PREFIX + walk.id, JSON.stringify(walk));
    const idx = readIndex(s);
    if (!idx.includes(walk.id)) {
      idx.push(walk.id);
      s.setItem(STORE_INDEX, JSON.stringify(idx));
    }
    return true;
  } catch {
    return false; // 容量いっぱいなど。メモリ上の記録は残る
  }
}

export function getWalk(id) {
  const s = storage();
  if (!s) return null;
  try {
    return JSON.parse(s.getItem(STORE_PREFIX + id));
  } catch {
    return null;
  }
}

// 保存した記録の一覧（新しい順）。途中で画面が閉じた記録は endedAt が null
export function listWalks() {
  const s = storage();
  if (!s) return [];
  return readIndex(s)
    .map(getWalk)
    .filter((w) => w && Array.isArray(w.points))
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function deleteWalk(id) {
  const s = storage();
  if (!s) return false;
  try {
    s.removeItem(STORE_PREFIX + id);
    s.setItem(STORE_INDEX, JSON.stringify(readIndex(s).filter((x) => x !== id)));
    return true;
  } catch {
    return false;
  }
}

function trackLength(points) {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += haversineM(points[i - 1], points[i]);
  return Math.round(d);
}

// ---------------------------------------------------------------- GPX

const xmlEsc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

function localStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return { date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`, hm: `${p(d.getHours())}${p(d.getMinutes())}`, hms: `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` };
}

// GPX 1.1。歩いた軌跡を <trk>、提案ルートを <rte> に入れる（route を入れないときは { includeRoute: false }）
export function walkToGPX(walk, { includeRoute = true } = {}) {
  const pts = walk.points || [];
  const st = localStamp(walk.startedAt || (pts[0] && pts[0][2]) || Date.now());
  const name = `さんぽ ${st.date}${walk.areaName ? ' ' + walk.areaName : walk.areaId ? ' ' + walk.areaId : ''}`;
  const L = [];
  L.push('<?xml version="1.0" encoding="UTF-8"?>');
  L.push(
    '<gpx version="1.1" creator="sanpo-map" xmlns="http://www.topografix.com/GPX/1/1" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">'
  );
  L.push('  <metadata>');
  L.push(`    <name>${xmlEsc(name)}</name>`);
  if (walk.startedAt) L.push(`    <time>${new Date(walk.startedAt).toISOString()}</time>`);
  L.push('  </metadata>');
  const rc = walk.route && walk.route.coords;
  if (includeRoute && Array.isArray(rc) && rc.length > 1) {
    L.push('  <rte>');
    L.push('    <name>提案ルート</name>');
    for (const [lon, lat] of rc) L.push(`    <rtept lat="${round6(lat)}" lon="${round6(lon)}"/>`);
    L.push('  </rte>');
  }
  L.push('  <trk>');
  L.push(`    <name>${xmlEsc(name)}</name>`);
  L.push('    <trkseg>');
  for (const [lon, lat, t] of pts) {
    L.push(`      <trkpt lat="${round6(lat)}" lon="${round6(lon)}"><time>${new Date(t).toISOString()}</time></trkpt>`);
  }
  L.push('    </trkseg>');
  L.push('  </trk>');
  L.push('</gpx>');
  return L.join('\n') + '\n';
}

export function gpxFilename(walk) {
  const st = localStamp(walk.startedAt || Date.now());
  return `sanpo-${st.date.replace(/-/g, '')}-${st.hm}.gpx`;
}

// GPX をファイルとして保存させる（ブラウザのダウンロード）
export function downloadGPX(walk, filename = gpxFilename(walk)) {
  const blob = new Blob([walkToGPX(walk)], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---------------------------------------------------------------- 擬似 GPS

function gauss() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// ルートに沿って位置を流す。offRouteAt（0〜1）の所で一度ルートから離れて戻る。
// timeScale で早回し（30 なら 30 倍速）。badRate の割合で精度の悪い点をまぜる。
function startSimulator(R, cfg, onPos) {
  const speed = (cfg.speed ?? SPEED_M_PER_MIN) / 60; // m/s
  const noiseM = cfg.noiseM ?? 5;
  const offAt = cfg.offRouteAt ?? 0.4;
  const offLen = cfg.offRouteLengthM ?? 200; // 外れている区間の長さ（ルート沿い）
  const offPeak = cfg.offRoutePeakM ?? 70; // 最も離れたときの距離
  const timeScale = cfg.timeScale ?? 1;
  const badRate = cfg.badRate ?? 0.03;
  const tickMs = cfg.tickMs ?? 1000 / Math.min(4, Math.max(1, timeScale)); // 実時間の間隔
  const t0 = Date.now();
  let simS = 0; // 経過した擬似時間（秒）
  const s0 = offAt * R.length;
  // 本物の GPS の誤差は前の点と似た向きにずれ続けるので、ゆっくり動く誤差にする（AR(1)、標準偏差 noiseM）
  const a = 0.85;
  let ex = 0;
  let ey = 0;
  const timer = setInterval(() => {
    simS += (tickMs / 1000) * timeScale;
    const s = speed * simS;
    const { xy, dir } = pointAt(R, s);
    let off = 0;
    if (offAt > 0 && s > s0 && s < s0 + offLen) off = offPeak * Math.sin((Math.PI * (s - s0)) / offLen);
    let x = xy[0] - dir[1] * off; // 進む向きの左へ
    let y = xy[1] + dir[0] * off;
    let acc = noiseM * 1.5 + Math.random() * noiseM;
    if (Math.random() < badRate) {
      acc = 80 + Math.random() * 60;
      x += gauss() * 50;
      y += gauss() * 50;
    } else {
      ex = a * ex + Math.sqrt(1 - a * a) * gauss() * noiseM;
      ey = a * ey + Math.sqrt(1 - a * a) * gauss() * noiseM;
      x += ex;
      y += ey;
    }
    const [lon, lat] = R.proj.inv([x, y]);
    onPos({ coords: { longitude: lon, latitude: lat, accuracy: acc }, timestamp: t0 + simS * 1000 });
  }, tickMs);
  return () => clearInterval(timer);
}

// ---------------------------------------------------------------- 画面の部品

const CSS = `
.${ID}-ui { position:absolute; inset:0; pointer-events:none; z-index:5;
  font: 15px/1.4 system-ui, -apple-system, "Hiragino Sans", sans-serif; color:#111; }
.${ID}-ui * { box-sizing:border-box; }
.${ID}-top { position:absolute; left:12px; right:12px;
  top: calc(10px + env(safe-area-inset-top)); display:flex; flex-direction:column; align-items:center; gap:6px; }
.${ID}-msg { background:#fff; border:1px solid #111; border-radius:6px; padding:5px 12px; text-align:center;
  box-shadow:0 1px 4px rgba(0,0,0,.2); }
.${ID}-msg[hidden] { display:none; }
.${ID}-bar { position:absolute; left:10px; right:10px; bottom: calc(28px + env(safe-area-inset-bottom));
  display:flex; align-items:center; gap:10px; background:#fff; border-radius:8px; padding:8px 8px 8px 14px;
  box-shadow:0 1px 4px rgba(0,0,0,.25); pointer-events:auto; }
.${ID}-stat { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.${ID}-pct { font-weight:600; font-variant-numeric:tabular-nums; margin-right:8px; }
.${ID}-rest { font-variant-numeric:tabular-nums; color:#444; }
.${ID}-btn { appearance:none; border:1px solid #888; background:#fff; color:#111; border-radius:6px;
  font:inherit; padding:6px 12px; pointer-events:auto; touch-action:manipulation; }
.${ID}-btn:active { background:#eee; }
.${ID}-btn[hidden] { display:none; }
.${ID}-recenter { position:absolute; right:10px; bottom: calc(86px + env(safe-area-inset-bottom));
  box-shadow:0 1px 4px rgba(0,0,0,.25); }
`;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function fmtDist(m) {
  return m < 1000 ? `${Math.round(m / 10) * 10}m` : `${(m / 1000).toFixed(1)}km`;
}

function buildUI(container) {
  if (!document.getElementById(`${ID}-css`)) {
    const st = document.createElement('style');
    st.id = `${ID}-css`;
    st.textContent = CSS;
    document.head.appendChild(st);
  }
  const root = el('div', `${ID}-ui`);
  const top = el('div', `${ID}-top`);
  const msg = el('div', `${ID}-msg`); // 外れた・完了
  const err = el('div', `${ID}-msg`); // 位置情報のエラー
  msg.hidden = true;
  err.hidden = true;
  top.append(err, msg);
  const bar = el('div', `${ID}-bar`);
  const stat = el('div', `${ID}-stat`);
  const pct = el('span', `${ID}-pct`);
  const rest = el('span', `${ID}-rest`, '現在地を探しています');
  stat.append(pct, rest);
  const stopBtn = el('button', `${ID}-btn`, '終了');
  stopBtn.type = 'button';
  bar.append(stat, stopBtn);
  const recenter = el('button', `${ID}-btn ${ID}-recenter`, '現在地へ');
  recenter.type = 'button';
  recenter.hidden = true;
  root.append(top, recenter, bar);
  container.appendChild(root);
  return { root, msg, err, pct, rest, stopBtn, recenter };
}

// ---------------------------------------------------------------- 地図の層

const EMPTY = { type: 'FeatureCollection', features: [] };

function addLayers(map, routeCoords) {
  const src = (name, data) => {
    if (!map.getSource(`${ID}-${name}`)) map.addSource(`${ID}-${name}`, { type: 'geojson', data });
  };
  const lyr = (spec) => {
    if (!map.getLayer(spec.id)) map.addLayer(spec);
  };
  src('route', { type: 'Feature', geometry: { type: 'LineString', coordinates: routeCoords }, properties: {} });
  src('track', EMPTY);
  src('acc', EMPTY);
  src('pos', EMPTY);
  lyr({ id: `${ID}-route-casing`, type: 'line', source: `${ID}-route`,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#fff', 'line-width': 9, 'line-opacity': 0.9 } });
  lyr({ id: `${ID}-route`, type: 'line', source: `${ID}-route`,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#000', 'line-width': 5, 'line-opacity': 0.85 } });
  lyr({ id: `${ID}-track`, type: 'line', source: `${ID}-track`,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: { 'line-color': '#1565c0', 'line-width': 3 } });
  lyr({ id: `${ID}-acc`, type: 'fill', source: `${ID}-acc`,
    paint: { 'fill-color': '#1565c0', 'fill-opacity': 0.12, 'fill-outline-color': '#1565c0' } });
  lyr({ id: `${ID}-pos`, type: 'circle', source: `${ID}-pos`,
    paint: { 'circle-radius': 7, 'circle-color': '#1565c0', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
}

function removeLayers(map) {
  for (const id of ['pos', 'acc', 'track', 'route', 'route-casing']) {
    if (map.getLayer(`${ID}-${id}`)) map.removeLayer(`${ID}-${id}`);
  }
  for (const id of ['pos', 'acc', 'track', 'route']) {
    if (map.getSource(`${ID}-${id}`)) map.removeSource(`${ID}-${id}`);
  }
}

// ---------------------------------------------------------------- ナビ本体

/**
 * @param {maplibregl.Map} map
 * @param {{coords: number[][], distanceM?: number, durationMin?: number}} route  suggestLoops の1本
 * @param {object} [opts]
 *   areaId, areaName       記録に残す場所
 *   speed = 80             残り時間の計算（m/分）
 *   offRouteM = 30         これより離れたら「ルートから外れています」
 *   maxAccuracyM = 50      これより精度の悪い点は記録・判定に使わない（表示はする）
 *   minStepM = 5           前の記録点からこれ未満の点は記録しない
 *   followZoom = 17        現在地を追うときの最小ズーム
 *   ui = true              画面の部品を地図の上に出す
 *   onStop(walk)           画面の「終了」で止めたとき
 *   simulate               擬似 GPS { speed, noiseM, offRouteAt, timeScale, badRate }
 * @returns {{ stop(): object, onUpdate(cb): () => void, recenter(): void, getState(): object, walk: object }}
 */
export function startNav(map, route, opts = {}) {
  if (!route || !Array.isArray(route.coords) || route.coords.length < 2) throw new Error('startNav: route.coords が必要です');
  const o = {
    speed: SPEED_M_PER_MIN, offRouteM: 30, maxAccuracyM: 50, minStepM: 5, followZoom: 17, ui: true,
    ...opts,
  };
  const R = prepRoute(route.coords);
  const goal = R.pts[R.pts.length - 1];

  const startedAt = Date.now();
  const st = localStamp(startedAt);
  const walk = {
    id: `walk-${st.date.replace(/-/g, '')}-${st.hms}`,
    startedAt,
    endedAt: null,
    areaId: o.areaId ?? route.areaId ?? null,
    areaName: o.areaName ?? null,
    route: JSON.parse(JSON.stringify(route)),
    points: [],
    distanceM: 0,
    completed: false,
  };
  const storageOk = storage() != null; // 記録は最初の点が来てから保存する（空の記録を残さない）

  const state = {
    position: null, // { lon, lat, accuracyM, t }
    distToRouteM: null,
    offRoute: false,
    progressM: 0,
    routeLengthM: Math.round(R.length),
    progressRatio: 0,
    remainingM: Math.round(R.length),
    remainingMin: Math.ceil(R.length / o.speed),
    done: false,
    following: true,
    pointsCount: 0,
    error: null, // 'insecure' | 'unsupported' | 'denied' | 'unavailable' | 'timeout'
    storageOk,
  };
  const listeners = new Set();
  let offCount = 0;
  let stopped = false;
  let lastSavedAt = 0;

  // --- 地図
  // 地図の style の読み込み前なら失敗するので、読めたとき（load / styledata）にもう一度足す。
  // 別の担当が setStyle しても描き直せるように styledata を見続ける
  const tryAdd = () => {
    if (stopped) return;
    try {
      if (!map.getSource(`${ID}-route`) || !map.getLayer(`${ID}-pos`)) {
        addLayers(map, route.coords);
        redraw();
      }
    } catch { /* style がまだ読めていない */ }
  };
  const onStyle = () => tryAdd();
  map.on('load', onStyle);
  map.on('styledata', onStyle);

  // ルート全体を見せてから、最初の位置が来たら追う
  try {
    const xs = route.coords.map((c) => c[0]);
    const ys = route.coords.map((c) => c[1]);
    map.fitBounds([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)]], { padding: 50, duration: 0 });
  } catch { /* 地図の準備前など */ }

  const setData = (name, data) => {
    const s = map.getSource(`${ID}-${name}`);
    if (s) s.setData(data);
  };
  function redraw() {
    setData('track', { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: walk.points.map((p) => [p[0], p[1]]) } });
    const p = state.position;
    if (p) {
      setData('pos', { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } });
      setData('acc', { type: 'Feature', properties: {}, geometry: circlePolygon([p.lon, p.lat], Math.max(1, p.accuracyM)) });
    }
  }
  tryAdd();

  // --- 画面の部品
  const ui = o.ui ? buildUI(map.getContainer()) : null;
  let stopArmed = null;
  if (ui) {
    ui.recenter.addEventListener('click', () => recenter());
    ui.stopBtn.addEventListener('click', () => {
      if (!stopArmed && !state.done) {
        // 誤って触ったときのために2回押しで止める（一周したあとは1回）
        ui.stopBtn.textContent = 'もう一度で終了';
        stopArmed = setTimeout(() => { stopArmed = null; ui.stopBtn.textContent = '終了'; }, 3000);
        return;
      }
      const w = stop();
      if (typeof o.onStop === 'function') o.onStop(w);
    });
  }
  function render() {
    if (!ui) return;
    if (state.position) {
      ui.pct.textContent = `${Math.round(state.progressRatio * 100)}%`;
      ui.rest.textContent = state.done ? '一周しました' : `残り ${fmtDist(state.remainingM)}・${state.remainingMin}分`;
    } else {
      ui.rest.textContent = state.error ? `${fmtDist(R.length)}・${Math.ceil(R.length / o.speed)}分` : '現在地を探しています';
    }
    if (state.offRoute && !state.done) {
      ui.msg.textContent = 'ルートから外れています';
      ui.msg.hidden = false;
    } else {
      ui.msg.hidden = true;
    }
    const errText = {
      insecure: '位置情報は https でのみ使えます',
      unsupported: 'この端末では位置情報が使えません',
      denied: '位置情報が許可されていません',
      unavailable: '現在地が取れません',
    }[state.error];
    ui.err.textContent = errText || '';
    ui.err.hidden = !errText;
    ui.recenter.hidden = state.following || !state.position;
  }
  render();

  // --- 地図を指で動かしたら追うのをやめる
  const onUserMove = (e) => {
    if (e && e.originalEvent && state.following) {
      state.following = false;
      render();
      emit();
    }
  };
  map.on('dragstart', onUserMove);

  function recenter() {
    state.following = true;
    const p = state.position;
    if (p) map.easeTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), o.followZoom), duration: 500 });
    render();
    emit();
  }

  // --- 位置が来たとき
  let firstFix = true;
  function onPosition(pos) {
    if (stopped) return;
    const lon = pos.coords.longitude;
    const lat = pos.coords.latitude;
    const acc = pos.coords.accuracy ?? 999;
    const t = Math.round(pos.timestamp || Date.now());
    state.position = { lon, lat, accuracyM: Math.round(acc), t };
    if (state.error && state.error !== 'insecure') state.error = null;

    if (acc <= o.maxAccuracyM) {
      // 記録（近すぎる点は間引く）
      const last = walk.points[walk.points.length - 1];
      if (!last || haversineM(last, [lon, lat]) >= o.minStepM) {
        if (last) walk.distanceM += Math.round(haversineM(last, [lon, lat]));
        walk.points.push([round6(lon), round6(lat), t, Math.round(acc * 10) / 10]);
        state.pointsCount = walk.points.length;
        // 逐次保存（2秒に1回まで）
        if (t - lastSavedAt > 2000 || walk.points.length === 1) {
          state.storageOk = saveWalk(walk);
          lastSavedAt = t;
        }
      }

      // ルートとの照合。周回なので、今の進み具合の近く（少し後ろ〜先）を優先して見る
      const p = R.proj.fwd([lon, lat]);
      const glob = locate(R, p);
      const win = locate(R, p, state.progressM - 40, state.progressM + 250 + acc);
      if (win.d <= o.offRouteM) state.progressM = Math.max(state.progressM, win.along);
      else if (glob.d <= o.offRouteM / 2 && glob.along > state.progressM) state.progressM = glob.along; // 先で合流した
      state.distToRouteM = Math.round(glob.d);

      // 外れた判定（2回続けて超えたら。戻るのは少し内側に入ってから）
      const wasOff = state.offRoute;
      if (glob.d > o.offRouteM) {
        offCount++;
        if (offCount >= 2) state.offRoute = true;
      } else if (glob.d < o.offRouteM * 0.8) {
        offCount = 0;
        state.offRoute = false;
      }
      if (state.offRoute && !wasOff) vibrate(200);

      state.progressRatio = Math.min(1, state.progressM / R.length);
      state.remainingM = Math.max(0, Math.round(R.length - state.progressM));
      state.remainingMin = Math.ceil(state.remainingM / o.speed);

      // 完了：9割以上進んで、出発地点（＝終点）の近くに戻った
      if (!state.done && state.progressRatio >= 0.9 && Math.hypot(p[0] - goal[0], p[1] - goal[1]) <= o.offRouteM) {
        state.done = true;
        state.offRoute = false;
        state.progressM = R.length;
        state.progressRatio = 1;
        state.remainingM = 0;
        state.remainingMin = 0;
        walk.completed = true;
        state.storageOk = saveWalk(walk);
        vibrate([100, 60, 100]);
      }
    }

    if (state.following) {
      const z = map.getZoom();
      map.easeTo({ center: [lon, lat], zoom: firstFix ? Math.max(z, o.followZoom) : z, duration: firstFix ? 800 : 500 });
    }
    firstFix = false;
    redraw();
    render();
    emit();
  }

  function onError(err) {
    if (stopped) return;
    state.error = { 1: 'denied', 2: 'unavailable', 3: 'timeout' }[err && err.code] || 'unavailable';
    render();
    emit();
  }

  function emit() {
    const snap = { ...state, position: state.position && { ...state.position } };
    for (const cb of listeners) {
      try { cb(snap); } catch (e) { console.error(e); }
    }
  }

  // --- 位置の取得
  let stopSource = () => {};
  if (o.simulate) {
    stopSource = startSimulator(R, o.simulate === true ? {} : o.simulate, onPosition);
  } else if (typeof window !== 'undefined' && window.isSecureContext === false) {
    state.error = 'insecure';
    render();
  } else if (!('geolocation' in navigator)) {
    state.error = 'unsupported';
    render();
  } else {
    const wid = navigator.geolocation.watchPosition(onPosition, onError, {
      enableHighAccuracy: true, maximumAge: 0, timeout: 20000,
    });
    stopSource = () => navigator.geolocation.clearWatch(wid);
  }

  // --- 画面を消さない（使えれば）
  let wakeLock = null;
  async function lockScreen() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch { wakeLock = null; }
  }
  const onVisible = () => {
    if (document.visibilityState === 'visible' && !stopped) lockScreen();
    else if (walk.points.length) saveWalk(walk); // 裏に回ったら保存しておく
  };
  const onHide = () => { if (walk.points.length) saveWalk(walk); };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('pagehide', onHide);
  lockScreen();

  function vibrate(p) {
    try { if (navigator.vibrate) navigator.vibrate(p); } catch { /* 使えない端末 */ }
  }

  // --- 止める
  function stop() {
    if (stopped) return walk;
    stopped = true;
    stopSource();
    if (stopArmed) clearTimeout(stopArmed);
    walk.endedAt = Date.now();
    const lastT = walk.points.length ? walk.points[walk.points.length - 1][2] : 0;
    if (lastT > walk.endedAt) walk.endedAt = lastT; // 擬似 GPS の早回し
    walk.distanceM = trackLength(walk.points);
    if (walk.points.length) state.storageOk = saveWalk(walk);
    else deleteWalk(walk.id);
    try { if (wakeLock) wakeLock.release(); } catch { /* */ }
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('pagehide', onHide);
    map.off('dragstart', onUserMove);
    map.off('styledata', onStyle);
    map.off('load', onStyle);
    if (ui) ui.root.remove();
    try { removeLayers(map); } catch { /* 地図が既に消えている */ }
    listeners.clear();
    return walk;
  }

  return {
    stop,
    onUpdate(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    recenter,
    getState: () => ({ ...state }),
    walk,
  };
}
