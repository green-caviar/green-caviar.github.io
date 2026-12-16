// 案C「鳥瞰」を闇と光で：場所に入ると地図が傾き、地形が立ち上がる（鳥瞰図）。候補は1本ずつ見せ、
// その道を辺ごとに見晴らしの順位で塗る（暗い紫＝狭い → 薄い黄＝開けた）。道が出たら、まわりの点は薄くする（引き算）。
import { registerViewmapRecolor, registerDem, TOKYO_BOUNDS, VIEWMAP_ZOOM, EMPTY, outsideMask, circle, routeEdges } from './look.js';

// 闇と光：狭い所は闇に沈み、開けた所ほど光る（2026-12-16 本人「最初に作った見晴らし図のように、闇と光で」）
export const C = {
  ground: '#0C0F14', // 地（夜）
  ink: '#ECE6D8', // 文字・線（月明かりの白）
  sub: '#9A98A0',
  edge: '#5A5E6E', // 道の縁（狭い区間の暗い紫も闇に埋もれないように）
  unknown: '#55596A',
  // 最初の見晴らし図（render_points.py）と同じ並び：暗い紫＝狭い → 赤紫 → 橙 → 薄い黄＝開けた
  ramp: ['#28285A', '#772F68', '#C35555', '#F4995A', '#FFECA0'],
};

// 引いた縮尺では、狭い所を強く透かし（VIEWMAP_GAMMA）、開けた所が光って見えるようにする
// （2026-12-15 本人「引いた時ほど見晴らしがいいところがわかりにくい」）
const VIEWMAP_OPACITY = 1;
const VIEWMAP_GAMMA = (z) => (z <= 10 ? 2.6 : z <= 12 ? 2.2 : 1.8);


export function createMap(container) {
  const vm = registerViewmapRecolor('vm-c', C.ramp, [0.2, 1], VIEWMAP_GAMMA); // 暗い点ほど透けて小さく見える（2026-12-14 本人）
  const dem = registerDem('dem-c');
  const map = new maplibregl.Map({
    container,
    style: {
      version: 8,
      sources: {
        pale: { type: 'raster', tiles: ['https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png'], tileSize: 256, minzoom: 2, maxzoom: 18 },
        shade: { type: 'raster-dem', tiles: [dem], tileSize: 256, minzoom: 2, maxzoom: 14, encoding: 'terrarium' },
        terrain: { type: 'raster-dem', tiles: [dem], tileSize: 256, minzoom: 2, maxzoom: 14, encoding: 'terrarium' },
        viewmap: { type: 'raster', tiles: [vm], tileSize: 256, minzoom: VIEWMAP_ZOOM.min, maxzoom: VIEWMAP_ZOOM.max, bounds: TOKYO_BOUNDS.flat() },
      },
      layers: [
        { id: 'bg', type: 'background', paint: { 'background-color': C.ground } },
        // 地理院の淡色地図を白黒反転して夜の地図にする（brightness-min > max で反転する）
        { id: 'pale', type: 'raster', source: 'pale', paint: { 'raster-saturation': -1, 'raster-brightness-min': 0.36, 'raster-brightness-max': 0, 'raster-opacity': ['interpolate', ['linear'], ['zoom'], 9, 0.55, 13, 0.8] } },
        { id: 'shade', type: 'hillshade', source: 'shade',
          paint: { 'hillshade-exaggeration': ['interpolate', ['linear'], ['zoom'], 9, 0.4, 13, 0.6], 'hillshade-shadow-color': '#000000', 'hillshade-highlight-color': '#3A4152', 'hillshade-accent-color': '#05070A', 'hillshade-illumination-direction': 315 } },
        { id: 'viewmap', type: 'raster', source: 'viewmap', paint: { 'raster-opacity': VIEWMAP_OPACITY, 'raster-opacity-transition': { duration: 600 }, 'raster-fade-duration': 0 } },
      ],
    },
    bounds: TOKYO_BOUNDS, fitBoundsOptions: { padding: { top: 60, bottom: 300, left: 10, right: 10 } },
    minZoom: 7, maxZoom: 18, maxPitch: 65, attributionControl: false,
  });
  return map;
}

export function addLayers(map) {
  map.addSource('ds-mask', { type: 'geojson', data: EMPTY });
  map.addSource('ds-rings', { type: 'geojson', data: EMPTY });
  map.addSource('ds-routes', { type: 'geojson', data: EMPTY });
  map.addSource('ds-edges', { type: 'geojson', data: EMPTY });
  map.addSource('ds-start', { type: 'geojson', data: EMPTY });
  map.addLayer({ id: 'ds-mask', type: 'fill', source: 'ds-mask', paint: { 'fill-color': C.ground, 'fill-opacity': 0.8 } });
  map.addLayer({ id: 'ds-rings', type: 'line', source: 'ds-rings', paint: { 'line-color': C.ink, 'line-width': 1.4, 'line-opacity': 0.6 } });
  const round = { 'line-join': 'round', 'line-cap': 'round' };
  // 選んだ道：灰色の縁 → 辺ごとの見晴らしの色（狭い区間の暗い紫も、縁で道と分かる）
  map.addLayer({ id: 'ds-routes-casing', type: 'line', source: 'ds-routes', filter: ['get', 'selected'], layout: round,
    paint: { 'line-color': C.edge, 'line-width': 10 } });
  map.addLayer({ id: 'ds-edges', type: 'line', source: 'ds-edges', layout: round,
    paint: {
      'line-width': 6,
      'line-color': ['case', ['<', ['get', 'rank'], 0], C.unknown,
        ['interpolate', ['linear'], ['get', 'rank'], 0, C.ramp[0], 25, C.ramp[1], 50, C.ramp[2], 75, C.ramp[3], 100, C.ramp[4]]],
    } });
  map.addLayer({ id: 'ds-routes-hit', type: 'line', source: 'ds-routes', layout: round, paint: { 'line-color': '#000', 'line-opacity': 0, 'line-width': 24 } });
  map.addLayer({ id: 'ds-start', type: 'circle', source: 'ds-start',
    paint: { 'circle-radius': 8, 'circle-color': C.ink, 'circle-stroke-color': C.ground, 'circle-stroke-width': 3, 'circle-pitch-alignment': 'map' } });
}

/** 場所に入ったら地形を立てる。東京都では平らに */
export function setTerrain(map, on) {
  map.setTerrain(on ? { source: 'terrain', exaggeration: 3.5 } : null);
}

export function setArea(map, areas, area) {
  map.getSource('ds-mask').setData(outsideMask(area));
  map.getSource('ds-rings').setData({
    type: 'FeatureCollection',
    features: (area ? [] : areas).map((a) => ({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: circle(a.center, a.radiusKm) } })),
  });
}

export function setStart(map, lonlat) {
  map.getSource('ds-start').setData(lonlat ? { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: lonlat } } : EMPTY);
}

/** 選んだ1本だけを描く。json はその場所の道のデータ（辺ごとの順位を取る） */
export function setRoutes(map, routes, selected, json) {
  const r = routes[selected];
  map.getSource('ds-routes').setData({
    type: 'FeatureCollection',
    features: r ? [{ type: 'Feature', properties: { i: selected, selected: true }, geometry: { type: 'LineString', coordinates: r.coords } }] : [],
  });
  map.getSource('ds-edges').setData(r ? routeEdges(json, r) : EMPTY);
  map.setPaintProperty('viewmap', 'raster-opacity', r ? 0.1 : VIEWMAP_OPACITY);
}

export function setOverlay(map, on) {
  for (const id of ['ds-rings', 'ds-routes-hit', 'ds-start']) { // 道の色は歩くときも残す
    map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  }
}

export function styleNav(map) {
  const set = (id, k, v) => { if (map.getLayer(id)) map.setPaintProperty(id, k, v); };
  // 歩くときも、道は辺ごとの見晴らしの色のまま見せたいので、nav.js の線は細い白の芯にする
  set('sanpo-nav-route-casing', 'line-opacity', 0);
  set('sanpo-nav-route', 'line-opacity', 0);
  set('sanpo-nav-track', 'line-color', C.ink);
  set('sanpo-nav-track', 'line-width', 7);
  set('sanpo-nav-acc', 'fill-color', C.ink);
  set('sanpo-nav-acc', 'fill-opacity', 0.08);
  set('sanpo-nav-acc', 'fill-outline-color', C.ink);
  set('sanpo-nav-pos', 'circle-color', C.ink);
  set('sanpo-nav-pos', 'circle-radius', 9);
  set('sanpo-nav-pos', 'circle-stroke-color', C.ground);
  set('sanpo-nav-pos', 'circle-stroke-width', 3);
}
