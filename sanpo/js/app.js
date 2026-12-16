// 案C「鳥瞰」（闇と光）の画面。下の余白に、選んだ1本の時間を大きく、その道の「見晴らしの並び」を1本の帯で見せる。
import { createApp, AREAS, fmtKm, fmtNum, mod } from './core.js';
import { rampColor, routeEdges, farthestPoint } from './look.js';
import { C, createMap, addLayers, setArea, setStart, setRoutes, setOverlay, styleNav, setTerrain } from './map.js';

const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined && k !== false) e.append(k);
  return e;
};

// 凡例：地図と同じく、暗い（狭い）側ほど透ける
document.documentElement.style.setProperty('--ramp', `linear-gradient(90deg, ${C.ramp[0]}55, ${C.ramp[2]}cc 50%, ${C.ramp[4]})`);

const map = createMap('map');
let app;
let current = null;
const CAM = { pitch: 58, bearing: -12 };

// 道を辺の順に並べ、長さの割合で見晴らしの色を並べた帯
function strip(route, json) {
  const segs = (route.edgeIds || []).map((e) => {
    const [, , len, , rank] = json.edges[e];
    return h('i', { style: `flex-grow:${len};background:${rank === null || rank === undefined ? C.unknown : rampColor(C.ramp, rank)}` });
  });
  return h('div', { class: 'strip', role: 'img', 'aria-label': `見晴らしの並び。平均 ${fmtNum(route.viewScore)}` }, ...segs);
}

function renderPlaces() {
  $('places').replaceChildren(...AREAS.map((a) => h('button', { type: 'button', class: 'place', on: { click: () => app.selectArea(a.id) } }, a.name)));
}

// ── 候補のカード（横にめくる。めくると地図の道も切り替わる） ──
let shown = null; // いま並べている routes
const PHOTOS = new URL('../data/photos/', import.meta.url).href;
let scrolling = false;
const DIRS = ['北', '北東', '東', '南東', '南', '南西', '西', '北西'];
function direction(route) {
  const s = route.coords[0];
  const f = farthestPoint(route);
  const dx = (f[0] - s[0]) * Math.cos((s[1] * Math.PI) / 180);
  const dy = f[1] - s[1];
  const deg = (Math.atan2(dx, dy) * 180) / Math.PI;
  return DIRS[Math.round(((deg + 360) % 360) / 45) % 8];
}

// 写真がないときの絵：ルートの形を辺ごとの見晴らしの色で
function shapeSVG(route, json) {
  const fc = routeEdges(json, route);
  const all = fc.features.flatMap((f) => f.geometry.coordinates);
  if (!all.length) return h('div', { class: 'ph' });
  const k = Math.cos((all[0][1] * Math.PI) / 180);
  const xs = all.map((p) => p[0] * k), ys = all.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const sc = 76 / Math.max(x1 - x0, y1 - y0, 1e-9);
  const ox = (88 - (x1 - x0) * sc) / 2, oy = (88 - (y1 - y0) * sc) / 2;
  const P = (p) => `${(ox + (p[0] * k - x0) * sc).toFixed(1)},${(oy + (y1 - p[1]) * sc).toFixed(1)}`;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 88 88');
  for (const f of fc.features) {
    const l = document.createElementNS(NS, 'polyline');
    const r = f.properties.rank;
    l.setAttribute('points', f.geometry.coordinates.map(P).join(' '));
    l.setAttribute('stroke', r < 0 ? C.unknown : rampColor(C.ramp, r));
    svg.append(l);
  }
  return h('div', { class: 'ph shape' }, svg);
}

function renderCards(routes, json) {
  shown = routes;
  const best = routes.length > 1 ? routes.reduce((b, r, i) => ((r.viewScore ?? -1) > (routes[b].viewScore ?? -1) ? i : b), 0) : -1;
  const cards = routes.map((r, i) => {
    // 写真は前もって選んでサイトに置いたもの（pipeline/build_stations.mjs）。読めるまではルートの形の絵
    const photo = h('div', { class: 'ph-wrap' }, shapeSVG(r, json));
    const p = r.photo;
    if (p?.file) {
      const img = h('img', { src: PHOTOS + p.file, alt: `${direction(r)}の道の写真`, decoding: 'async' });
      img.addEventListener('load', () => photo.classList.add('has-photo'));
      photo.prepend(img);
      photo.append(h('a', { class: 'by', href: p.page, target: '_blank', rel: 'noopener' }, p.by ? `© ${p.by}` : 'Mapillary'));
    }
    return h('article', { class: 'card', 'data-cand': i, on: { click: (ev) => { if (!ev.target.closest('a')) app.selectRoute(i, true); } } },
      h('div', { class: 'card-top' },
        photo,
        h('div', { class: 'card-name' },
          i === best ? h('span', { class: 'badge' }, 'いちばん開けた') : null,
          h('h2', {}, `${direction(r)}へまわる道`))),
      h('dl', { class: 'stats' },
        h('div', {}, h('dt', {}, '時間'), h('dd', {}, fmtNum(r.durationMin ?? r.minutes), h('small', {}, '分'))),
        h('div', {}, h('dt', {}, '距離'), h('dd', {}, ...kmParts(r.distanceM))),
        h('div', {}, h('dt', {}, '見晴らし'), h('dd', {}, fmtNum(r.viewScore)))));
  });
  const list = h('div', { class: 'cards', role: 'list', 'aria-label': '歩く道の候補' }, ...cards);
  let t = 0;
  list.addEventListener('scroll', () => {
    if (scrolling) return;
    clearTimeout(t);
    t = setTimeout(() => {
      const mid = list.scrollLeft + list.clientWidth / 2;
      let i = 0, bd = Infinity;
      [...list.children].forEach((c, j) => { const d = Math.abs(c.offsetLeft + c.offsetWidth / 2 - mid); if (d < bd) { bd = d; i = j; } });
      if (i !== app.state.selected) app.selectRoute(i, true);
    }, 90);
  }, { passive: true });
  $('detail').replaceChildren(list);
}

function kmParts(m) {
  const t = fmtKm(m);
  const u = t.endsWith('km') ? 'km' : 'm';
  return [t.slice(0, -u.length), h('small', {}, u)];
}

function markSelected(sel) {
  const list = document.querySelector('.cards');
  if (!list) return;
  [...list.children].forEach((c, j) => c.setAttribute('aria-current', String(j === sel)));
  const c = list.children[sel];
  const left = c.offsetLeft - (list.clientWidth - c.offsetWidth) / 2;
  if (Math.abs(list.scrollLeft - left) > 4) {
    scrolling = true;
    list.scrollTo({ left, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    setTimeout(() => { scrolling = false; }, 450);
  }
}

// ── 歩いた記録の1行：日付と場所・時間と距離、「3Dで見る」（写真を選んで再生）と「GPX」 ──
function walkItem(w) {
  const d = new Date(w.startedAt);
  const min = w.endedAt ? Math.round((w.endedAt - w.startedAt) / 60000) : null;
  const dist = w.distanceM ?? w.route?.distanceM;
  const photos = h('input', { type: 'file', accept: 'image/*', multiple: '', hidden: '' });
  const count = h('span', { class: 'sub' }, '写真なし');
  photos.addEventListener('change', () => { count.textContent = photos.files.length ? `写真 ${photos.files.length}枚` : '写真なし'; });
  const opts = h('div', { class: 'w-opts', hidden: '' },
    h('label', { class: 'act' }, '写真を選ぶ', photos), count,
    h('button', { type: 'button', class: 'act go-replay', on: { click: () => app.replayWalk(w, [...photos.files]) } }, '再生'));
  return h('li', {},
    h('div', { class: 'w-row' },
      h('div', { class: 'w-what' },
        h('span', { class: 'w-name' }, `${d.getMonth() + 1}月${d.getDate()}日　${w.areaName || ''}`),
        h('span', { class: 'sub' }, [min !== null ? `${min}分` : '途中まで', dist ? fmtKm(dist) : null].filter(Boolean).join('・'))),
      h('button', { type: 'button', class: 'act', on: { click: () => { opts.hidden = !opts.hidden; } } }, '3Dで見る'),
      h('button', { type: 'button', class: 'act', on: { click: () => downloadGPX(w) } }, 'GPX')),
    opts);
}

async function downloadGPX(w) {
  const nav = await mod('nav');
  if (!nav?.walkToGPX) return;
  const blob = new Blob([nav.walkToGPX(w)], { type: 'application/gpx+xml' });
  const a = h('a', { href: URL.createObjectURL(blob), download: nav.gpxFilename ? nav.gpxFilename(w) : `${w.id || 'walk'}.gpx` });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const ui = {
  area(a) {
    current = a;
    setArea(map, AREAS, a);
    setTerrain(map, !!a);
    document.body.dataset.view = a ? 'area' : 'tokyo';
    $('here').textContent = a ? a.name : '';
  },
  message(t) { $('msg').textContent = t; },
  start(ll) { setStart(map, ll); },
  stations(list, sel) {
    $('stations').replaceChildren(...list.map((st) => h('button', {
      type: 'button', class: 'st', 'aria-pressed': String(st.id === sel), on: { click: () => app.selectStation(st.id) },
    }, st.name)));
    if (list.length) $('stations').append(h('span', { class: 'st-from' }, 'から歩く'));
  },
  routes(routes, sel) {
    const json = app?.state.json;
    setRoutes(map, routes, sel, json);
    document.body.dataset.routes = routes.length ? '1' : '';
    if (!routes[sel]) { $('detail').replaceChildren(); shown = null; return; }
    if (shown !== routes) renderCards(routes, json);
    markSelected(sel);
  },
  walking(on) {
    document.body.dataset.mode = on ? (on === 'replay' ? 'replay' : 'walk') : '';
    setOverlay(map, !on);
    setTerrain(map, !on && !!current);
    if (on === true) {
      const r = app.state.routes[app.state.selected];
      $('w-strip').replaceChildren(app.state.json ? strip(r, app.state.json) : '');
      map.easeTo({ pitch: CAM.pitch, duration: 0 });
    }
  },
  navUpdate(st) {
    if (!st) return;
    styleNav(map);
    $('w-rest').textContent = st.done ? '一周しました' : st.position ? `残り ${fmtKm(st.remainingM)}` : '現在地を探しています';
    $('w-min').textContent = st.done || !st.position ? '' : `あと${st.remainingMin}分で出発地点`;
    $('w-strip').style.setProperty('--p', st.progressRatio || 0);
    $('w-off').hidden = !(st.offRoute && !st.done);
    $('w-stop').textContent = st.armed ? 'もう一度で終了' : '終了';
    $('w-recenter').hidden = st.following !== false || !st.position;
  },
  walks(list) {
    $('walks').hidden = !list;
    if (!list) return;
    $('walk-list').replaceChildren(...(list.length ? list.map(walkItem) : [h('li', { class: 'sub' }, 'まだありません')]));
  },
  padding() {
    const top = $('top').getBoundingClientRect().bottom;
    const bottom = window.innerHeight - $('cap').getBoundingClientRect().top;
    return { top: top + 10, bottom: bottom + 10, left: 30, right: 30 };
  },
};

map.on('load', () => {
  addLayers(map);
  app = createApp(map, ui, {
    afterLoad: true,
    tokyoPadding: { top: 60, bottom: 300, left: 10, right: 10 },
    areaCamera: () => CAM,
    routeCamera: () => CAM,
    fitSelectedOnly: true,
    replay: { colors: { done: C.ramp[3], rest: C.sub }},
  });
  ui.area(null);
  window.sanpoApp = app; // 確かめ用
});

$('btn-walk').addEventListener('click', () => app.startWalk());
$('btn-back').addEventListener('click', () => app.selectArea(null));
$('w-stop').addEventListener('click', () => app.stopWalk());
$('w-recenter').addEventListener('click', () => app.state.nav?.recenter());
$('btn-walks').addEventListener('click', () => ($('walks').hidden ? app.openWalks() : ui.walks(null)));
$('btn-walks-close').addEventListener('click', () => ui.walks(null));
$('btn-replay-close').addEventListener('click', () => app.stopReplay());
renderPlaces();
