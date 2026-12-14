// 画面の流れ（見た目は app.js の ui に任せる）。dev/design/shared/core.js から本番へ移したもの。
// 東京都 → 場所 → 地図をタップ（出発地点）→ 候補を選ぶ → 歩く（nav.js）→ 記録 → 3D（replay.js）
// ui が受け取る呼び出し：
//   area(area|null)            場所が変わった
//   message(text)              状態の短い文（空文字で消す）
//   start(lonlat|null)         出発地点
//   routes(routes, selected)   候補（選んだ添字）
//   walking(on)                歩く画面に入る／出る
//   navUpdate(st)              nav.js の状態（progressRatio・remainingM・remainingMin・offRoute・done・following など）
//   walks(list|null)           記録の一覧（null で閉じる）
//   padding()                  地図を寄せるときの余白
import { AREA_DATA, JS, TOKYO_BOUNDS, areaBounds, bboxOf } from './look.js';

export const AREAS = [
  { id: 'ariake', name: '有明', center: [139.7930, 35.6350], radiusKm: 3.0 },
  { id: 'kunitachi', name: '国立周辺', center: [139.4410, 35.6900], radiusKm: 3.5 },
  { id: 'seiseki', name: '聖蹟桜ヶ丘', center: [139.4470, 35.6480], radiusKm: 3.0 },
];
const MINUTES = [15, 30, 60];
const SPEED = 80;

const modCache = {};
export function mod(name) {
  if (!(name in modCache)) {
    modCache[name] = import(`${JS}${name}.js`).catch((e) => {
      console.warn(`${name}.js を読めません`, e);
      return null;
    });
  }
  return modCache[name];
}

export function inArea(area, [lon, lat]) {
  const dx = (lon - area.center[0]) * 111.32 * Math.cos((area.center[1] * Math.PI) / 180);
  const dy = (lat - area.center[1]) * 110.574;
  return Math.hypot(dx, dy) <= area.radiusKm;
}

export const fmtKm = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)}km` : `${Math.round(m)}m`);
export const fmtNum = (v) => (v === null || v === undefined || Number.isNaN(v) ? '—' : String(Math.round(v)));

/**
 * @param {maplibregl.Map} map
 * @param {object} ui   上の呼び出し
 * @param {object} [o]  tokyoPadding, areaCamera(area) → fitBounds の追加（pitch など）, routeCamera
 */
export function createApp(map, ui, o = {}) {
  const state = {
    area: null, graph: null, graphFor: null, json: null,
    start: null, routes: [], selected: -1, nav: null, replay: null, token: 0,
  };

  const tokyoView = () => map.fitBounds(TOKYO_BOUNDS, {
    padding: o.tokyoPadding || { top: 60, bottom: 50, left: 10, right: 10 }, duration: 900, pitch: 0, bearing: 0,
  });

  function clearRoutes() {
    state.start = null;
    state.routes = [];
    state.selected = -1;
    ui.start(null);
    ui.routes([], -1);
  }

  async function selectArea(id) {
    const token = ++state.token;
    clearRoutes();
    state.area = AREAS.find((a) => a.id === id) || null;
    ui.area(state.area);
    history.replaceState(null, '', state.area ? `#${state.area.id}` : location.pathname + location.search);
    if (!state.area) {
      ui.message('');
      tokyoView();
      return;
    }
    const area = state.area;
    map.fitBounds(areaBounds(area), { padding: ui.padding(), duration: 1200, ...(o.areaCamera ? o.areaCamera(area) : {}) });
    if (state.graphFor === area.id && state.graph) {
      ui.message('地図をタップして出発地点');
      return;
    }
    state.graph = null;
    state.graphFor = null;
    state.json = null;
    ui.message('道を読み込み中');
    let json = null;
    try {
      const res = await fetch(`${AREA_DATA}${area.id}.json`);
      if (res.ok) json = await res.json();
    } catch (e) {
      console.warn(e);
    }
    if (token !== state.token) return;
    if (!json) { ui.message(`${area.name}の道のデータがまだありません`); return; }
    const route = await mod('route');
    if (token !== state.token) return;
    if (!route?.loadArea) { ui.message('ルートの提案は準備中です'); return; }
    try {
      state.graph = route.loadArea(json);
      state.graphFor = area.id;
      state.json = json;
      ui.message('地図をタップして出発地点');
    } catch (e) {
      console.error(e);
      ui.message('道のデータを読めませんでした');
    }
  }

  async function suggestFrom(lonlat) {
    if (!state.graph) return;
    const route = await mod('route');
    if (!route?.suggestLoops) { ui.message('ルートの提案は準備中です'); return; }
    const token = state.token;
    clearRoutes();
    state.start = lonlat;
    ui.start(lonlat);
    ui.message('探しています');
    await new Promise((r) => setTimeout(r, 30));
    let routes = [];
    try {
      routes = (await route.suggestLoops(state.graph, lonlat, { minutes: MINUTES, speed: SPEED })) || [];
    } catch (e) {
      console.error(e);
    }
    if (token !== state.token) return;
    state.routes = routes;
    if (!routes.length) { ui.message('ここからは周回が見つかりません'); return; }
    ui.message('');
    selectRoute(Math.min(1, routes.length - 1), o.fitSelectedOnly);
    if (!o.fitSelectedOnly) fit(routes);
  }

  function fit(routes) {
    const pts = [].concat(routes).flatMap((r) => r.coords);
    map.fitBounds(bboxOf(pts), { padding: ui.padding(), maxZoom: 16, duration: 700, ...(o.routeCamera ? o.routeCamera() : {}) });
  }

  function selectRoute(i, doFit) {
    state.selected = i;
    ui.routes(state.routes, i);
    if (doFit) fit(state.routes[i]);
  }

  const onLoad = () => {
    map.on('click', (e) => {
      if (state.nav || state.replay) return;
      if (e.originalEvent && e.originalEvent.target !== map.getCanvas()) return; // 地図の上の札を押したとき
      const lonlat = [e.lngLat.lng, e.lngLat.lat];
      if (!state.area) {
        const hit = AREAS.find((a) => inArea(a, lonlat));
        if (hit) selectArea(hit.id);
        return;
      }
      if (state.routes.length && map.getLayer('ds-routes-hit')) {
        const f = map.queryRenderedFeatures(e.point, { layers: ['ds-routes-hit'] });
        if (f.length) {
          const i = f.map((x) => x.properties.i).find((x) => x !== state.selected) ?? f[0].properties.i;
          selectRoute(i, false);
          return;
        }
      }
      if (!inArea(state.area, lonlat)) {
        const other = AREAS.find((a) => inArea(a, lonlat));
        if (other) selectArea(other.id);
        return;
      }
      suggestFrom(lonlat);
    });
    const fromHash = location.hash.slice(1);
    if (AREAS.some((a) => a.id === fromHash)) selectArea(fromHash);
  };
  // 案の層を足してから作るときは afterLoad: true（もう load は来ない）
  if (o.afterLoad) setTimeout(onLoad, 0);
  else map.on('load', onLoad);

  // ---------------------------------------------------------------- 歩く

  let stopArmed = null;
  async function startWalk(simulate) {
    const r = state.routes[state.selected];
    if (!r) return;
    const nav = await mod('nav');
    if (!nav?.startNav) { ui.message('ナビは準備中です'); return; }
    ui.walking(true);
    try {
      state.nav = nav.startNav(map, r, {
        areaId: state.area?.id, areaName: state.area?.name, ui: false, followZoom: 16,
        simulate: simulate || (new URLSearchParams(location.search).get('sim') ? { timeScale: 30 } : undefined),
      });
      state.nav.onUpdate((st) => ui.navUpdate(st));
      ui.navUpdate(state.nav.getState());
    } catch (e) {
      console.error(e);
      state.nav = null;
      ui.walking(false);
    }
  }

  /** 2回押しで止める（一周したあとは1回）。戻り値：止めたら true */
  function stopWalk() {
    if (!state.nav) return true;
    const st = state.nav.getState();
    if (!stopArmed && !st.done) {
      stopArmed = setTimeout(() => { stopArmed = null; ui.navUpdate({ ...state.nav?.getState(), armed: false }); }, 3000);
      ui.navUpdate({ ...st, armed: true });
      return false;
    }
    clearTimeout(stopArmed);
    stopArmed = null;
    const n = state.nav;
    state.nav = null;
    try { n.stop(); } catch (e) { console.warn(e); }
    ui.walking(false);
    openWalks();
    return true;
  }

  // ---------------------------------------------------------------- 記録と 3D

  async function openWalks() {
    const nav = await mod('nav');
    let walks = [];
    try { walks = (nav?.listWalks && nav.listWalks()) || []; } catch (e) { console.error(e); }
    ui.walks(walks);
  }

  async function replayWalk(w, photos = []) {
    const replay = await mod('replay');
    if (!replay?.startReplay) return;
    const pts = (w.points || []).filter((p) => Array.isArray(p) && p.length >= 2);
    const useTrack = pts.length >= 2;
    const coords = useTrack ? pts.map((p) => [p[0], p[1]]) : w.route?.coords;
    if (!coords || coords.length < 2) return;
    const times = useTrack && pts.every((p) => typeof p[2] === 'number') ? pts.map((p) => p[2]) : undefined;
    ui.walks(null);
    ui.walking('replay');
    state.replay = replay.startReplay(map, { coords, times, photos, ...(o.replay || {}), onStop: () => stopReplay() });
  }

  function stopReplay() {
    const r = state.replay;
    if (!r) return;
    state.replay = null;
    try { r.stop(); } catch (e) { console.warn(e); }
    ui.walking(false);
    openWalks();
  }

  // 確かめ用（スクリーンショットのスクリプトから呼ぶ）
  window.sanpoMap = map;
  window.sanpoSelectArea = selectArea;
  window.sanpoReady = () => !!state.graph;
  window.sanpoSimWalk = () => startWalk({ timeScale: 30, offRouteAt: 0.9 });

  return { state, selectArea, selectRoute, startWalk, stopWalk, openWalks, replayWalk, stopReplay, tokyoView };
}
