// さんぽmap：周回ルートの探索（担当2）。DOM と地図に依存しない純粋な関数。
//
// 考え方（短く）
// 1. 辺の重み = 長さ × (1 + A × (1 − 順位/100))。見通しの低い道ほど「遠く」感じるようにする。
//    順位が null の辺は UNKNOWN_RANK として扱う。曲がるたびに少し、引き返し（Uターン）には大きく罰則。
// 2. 出発点を通る円を考え、その円の上に中継点を k−1 個（k = 3, 4）置く。円の向きは 30° ずつ 12 通り。
//    中継点は、理想の位置の近くで見通しのいいノードに寄せる（道のりで D/2 より遠いノードは使わない）。
// 3. 出発点 → 中継点 → … → 出発点 を、上の重みの最短路（A*）でつなぐ。前の区間で使った辺と、
//    それに 20m 以内で並ぶ辺（上下線が分かれた道など）は重くして、同じ道を戻らないようにする。
//    長さが目標から外れたら円の大きさを直して作り直す（最大3回）。
// 4. 重みの強さを3通り（強い・弱い・見晴らしを考えない）にして候補を集め、長さ（目標 ±15% を優先）、
//    見晴らしの点数、重複の割合（形で測る）、曲がる回数で比べて最良を取る。
// 乱数は使わない（同じ入力なら同じ結果）。

const SPEED_DEFAULT = 80; // m/分
const UNKNOWN_RANK = 40; // 見通しがわからない辺は、やや低めとして扱う
const VIEW_A = 1.6; // 順位 0 の辺は 長さ × 2.6、順位 100 の辺は 長さ × 1.0
const VIEW_A_MID = 0.6; // 寄り道を控えめにした重み（候補を増やすため）
const REUSE_FACTOR = 5; // 同じ周回の前の区間で使った辺の重みの倍率
const NEAR_REUSE_FACTOR = 2.5; // 出発点の近くでは軽めにする
const NEAR_START_M = 200; // 出発点からこの距離の中の重複は大目に見る
const TWIN_M = 20; // 別の辺でも、これより近く並んでいれば「同じ道」とみなす（上下線が分かれた道など）
const TOL = 0.15; // 長さの許容（±15%）
const BEARINGS = 12;
const POLYGONS = [3, 4];
const MAX_TRIES = 3;

// ---------------------------------------------------------------- 読み込み

export function loadArea(json) {
  const nodesLL = json.nodes;
  const n = nodesLL.length;
  const lon0 = json.center ? json.center[0] : nodesLL[0][0];
  const lat0 = json.center ? json.center[1] : nodesLL[0][1];
  const mx = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const my = 110540;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = (nodesLL[i][0] - lon0) * mx;
    y[i] = (nodesLL[i][1] - lat0) * my;
  }

  const E = json.edges;
  const m = E.length;
  const eu = new Int32Array(m);
  const ev = new Int32Array(m);
  const elen = new Float64Array(m);
  const erank = new Float64Array(m); // NaN = わからない
  const bearU = new Float64Array(m); // u を出るときの向き（ラジアン）
  const bearV = new Float64Array(m); // v を出るときの向き
  const deg = new Int32Array(n);
  for (let e = 0; e < m; e++) {
    const [u, v, len, , rank, shape] = E[e];
    eu[e] = u;
    ev[e] = v;
    const ex = x[v] - x[u];
    const ey = y[v] - y[u];
    elen[e] = Math.max(1, len || Math.hypot(ex, ey));
    erank[e] = rank === null || rank === undefined ? NaN : rank;
    // 端の向きは、端点に最も近い途中の点で測る
    let ax = x[v], ay = y[v], bx = x[u], by = y[u];
    if (shape && shape.length) {
      const f = shape[0];
      const l = shape[shape.length - 1];
      ax = (f[0] - lon0) * mx; ay = (f[1] - lat0) * my;
      bx = (l[0] - lon0) * mx; by = (l[1] - lat0) * my;
    }
    bearU[e] = Math.atan2(ay - y[u], ax - x[u]);
    bearV[e] = Math.atan2(by - y[v], bx - x[v]);
    deg[u]++;
    deg[v]++;
  }

  // 隣接（CSR）
  const adjStart = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) adjStart[i + 1] = adjStart[i] + deg[i];
  const fill = adjStart.slice(0, n);
  const adjEdge = new Int32Array(2 * m);
  const adjTo = new Int32Array(2 * m);
  for (let e = 0; e < m; e++) {
    const u = eu[e], v = ev[e];
    adjEdge[fill[u]] = e; adjTo[fill[u]++] = v;
    adjEdge[fill[v]] = e; adjTo[fill[v]++] = u;
  }

  // 連結成分（いちばん大きいものだけを出発点・中継点に使う）
  const comp = new Int32Array(n).fill(-1);
  const compSize = [];
  const stack = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const c = compSize.length;
    let sp = 0, size = 0;
    stack[sp++] = s; comp[s] = c;
    while (sp) {
      const u = stack[--sp]; size++;
      for (let k = adjStart[u]; k < adjStart[u + 1]; k++) {
        const w = adjTo[k];
        if (comp[w] === -1) { comp[w] = c; stack[sp++] = w; }
      }
    }
    compSize.push(size);
  }
  let mainComp = 0;
  for (let c = 1; c < compSize.length; c++) if (compSize[c] > compSize[mainComp]) mainComp = c;

  // ノードの見晴らし（つながる辺の順位の、長さで重みづけした平均。わからなければ NaN）
  const nodeView = new Float64Array(n).fill(NaN);
  for (let u = 0; u < n; u++) {
    let s = 0, w = 0;
    for (let k = adjStart[u]; k < adjStart[u + 1]; k++) {
      const e = adjEdge[k];
      if (!Number.isNaN(erank[e])) { s += erank[e] * elen[e]; w += elen[e]; }
    }
    if (w > 0) nodeView[u] = s / w;
  }

  // 空間の索引（100m の格子。大きい成分のノードだけ）
  const CELL = 100;
  const grid = new Map();
  for (let u = 0; u < n; u++) {
    if (comp[u] !== mainComp) continue;
    const key = cellKey(Math.floor(x[u] / CELL), Math.floor(y[u] / CELL));
    let a = grid.get(key);
    if (!a) grid.set(key, (a = []));
    a.push(u);
  }

  // 重み（見晴らしあり／なし）
  const wView = new Float64Array(m);
  const wMid = new Float64Array(m);
  const wPlain = new Float64Array(m);
  for (let e = 0; e < m; e++) {
    const r = Number.isNaN(erank[e]) ? UNKNOWN_RANK : erank[e];
    wView[e] = elen[e] * (1 + VIEW_A * (1 - r / 100));
    wMid[e] = elen[e] * (1 + VIEW_A_MID * (1 - r / 100));
    wPlain[e] = elen[e];
  }

  // 辺の形（平面の座標。端点を含む）と中点
  const epts = new Array(m);
  const emidX = new Float64Array(m);
  const emidY = new Float64Array(m);
  for (let e = 0; e < m; e++) {
    const shape = E[e][5] || [];
    const a = new Float64Array(2 * (shape.length + 2));
    a[0] = x[eu[e]]; a[1] = y[eu[e]];
    for (let i = 0; i < shape.length; i++) {
      a[2 * i + 2] = (shape[i][0] - lon0) * mx; a[2 * i + 3] = (shape[i][1] - lat0) * my;
    }
    a[a.length - 2] = x[ev[e]]; a[a.length - 1] = y[ev[e]];
    epts[e] = a;
    // 中点（道のりで半分の位置）
    let L = 0;
    for (let i = 2; i < a.length; i += 2) L += Math.hypot(a[i] - a[i - 2], a[i + 1] - a[i - 1]);
    let half = L / 2, mxv = a[0], myv = a[1];
    for (let i = 2; i < a.length; i += 2) {
      const l = Math.hypot(a[i] - a[i - 2], a[i + 1] - a[i - 1]);
      if (l >= half && l > 0) { const f = half / l; mxv = a[i - 2] + f * (a[i] - a[i - 2]); myv = a[i - 1] + f * (a[i + 1] - a[i - 1]); break; }
      half -= l; mxv = a[i]; myv = a[i + 1];
    }
    emidX[e] = mxv; emidY[e] = myv;
  }

  // 辺の中点の格子（TWIN_M）。並んだ別の辺を探すため
  const midGrid = new Map();
  for (let e = 0; e < m; e++) {
    const key = cellKey(Math.floor(emidX[e] / TWIN_M), Math.floor(emidY[e] / TWIN_M));
    let a = midGrid.get(key);
    if (!a) midGrid.set(key, (a = []));
    a.push(e);
  }

  const elev = Array.isArray(json.nodeElev) ? json.nodeElev : null;

  return {
    id: json.id, name: json.name, n, m, lon0, lat0, mx, my,
    nodesLL, x, y, elev, edgesRaw: E, epts, emidX, emidY, midGrid,
    eu, ev, elen, erank, bearU, bearV, adjStart, adjEdge, adjTo,
    comp, mainComp, nodeView, grid, CELL, wView, wMid, wPlain,
    // 探索用の作業領域（使い回す）
    _ws: makeWorkspace(n, m),
  };
}

function cellKey(i, j) { return i * 100003 + j; }

function makeWorkspace(n, m) {
  return {
    g: new Float64Array(n),
    pe: new Int32Array(n),
    stamp: new Int32Array(n),
    closed: new Int32Array(n),
    cur: 0,
    used: new Int32Array(m), // 周回の中で辺を使った印（stamp）
    nearUsed: new Int32Array(m), // 使った辺に並ぶ辺の印（stamp）
    usedStamp: 0,
    heapK: new Float64Array(1024),
    heapV: new Int32Array(1024),
  };
}

// ---------------------------------------------------------------- 最寄りのノード

export function nearestNode(graph, [lon, lat]) {
  const px = (lon - graph.lon0) * graph.mx;
  const py = (lat - graph.lat0) * graph.my;
  return nearestXY(graph, px, py);
}

function nearestXY(graph, px, py) {
  const { grid, CELL, x, y, comp, mainComp, n } = graph;
  const ci = Math.floor(px / CELL), cj = Math.floor(py / CELL);
  let best = -1, bestD = Infinity;
  const visit = (i, j) => {
    const a = grid.get(cellKey(i, j));
    if (!a) return;
    for (const u of a) {
      const d = (x[u] - px) ** 2 + (y[u] - py) ** 2;
      if (d < bestD || (d === bestD && u < best)) { bestD = d; best = u; }
    }
  };
  for (let r = 0; r <= 30; r++) {
    // 輪の r 番目のセルだけを調べる
    if (r === 0) visit(ci, cj);
    for (let k = -r; k <= r && r > 0; k++) {
      visit(ci + k, cj - r); visit(ci + k, cj + r);
      if (k > -r && k < r) { visit(ci - r, cj + k); visit(ci + r, cj + k); }
    }
    // 見つかった点より外の輪には、もっと近い点はない
    if (best >= 0 && Math.sqrt(bestD) <= r * CELL) return best;
  }
  // 遠い（3km 以上）ときは全部を見る
  for (let u = 0; u < n; u++) {
    if (comp[u] !== mainComp) continue;
    const d = (x[u] - px) ** 2 + (y[u] - py) ** 2;
    if (d < bestD || (d === bestD && u < best)) { bestD = d; best = u; }
  }
  return best;
}

// 理想の位置 (px,py) の近く（半径 rho）で、見晴らしのいいノードを選ぶ。
// 道のりで出発点から maxNet より遠いノード（川の向こうなど）は選ばない。見つからなければ -1
function pickWaypoint(graph, px, py, rho, useView, dnet, maxNet) {
  const { grid, CELL, x, y, nodeView } = graph;
  let best = -1, bestS = -Infinity;
  for (let pass = 0; pass < 2 && best < 0; pass++) {
    const rr = pass === 0 ? rho : rho * 2.5; // 近くに無ければ範囲を広げる
    const i0 = Math.floor((px - rr) / CELL), i1 = Math.floor((px + rr) / CELL);
    const j0 = Math.floor((py - rr) / CELL), j1 = Math.floor((py + rr) / CELL);
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const a = grid.get(cellKey(i, j));
        if (!a) continue;
        for (const u of a) {
          if (!(dnet[u] <= maxNet)) continue;
          const d = Math.hypot(x[u] - px, y[u] - py);
          if (d > rr) continue;
          let sc = -40 * (d / rho);
          if (useView) sc += Number.isNaN(nodeView[u]) ? UNKNOWN_RANK : nodeView[u];
          if (sc > bestS || (sc === bestS && u < best)) { bestS = sc; best = u; }
        }
      }
    }
  }
  return best;
}

// 出発点からの道のり（長さだけ、limit まで）
function netDistances(graph, s, limit) {
  const { n, adjStart, adjEdge, adjTo, elen } = graph;
  const d = new Float64Array(n).fill(Infinity);
  const hk = [], hv = [];
  const push = (k, v) => {
    let i = hk.length; hk.push(k); hv.push(v);
    while (i > 0) { const p = (i - 1) >> 1; if (hk[p] <= k) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p; }
    hk[i] = k; hv[i] = v;
  };
  const pop = () => {
    const v = hv[0], k = hk.pop(), vv = hv.pop();
    if (hk.length) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= hk.length) break;
        if (c + 1 < hk.length && hk[c + 1] < hk[c]) c++;
        if (k <= hk[c]) break;
        hk[i] = hk[c]; hv[i] = hv[c]; i = c;
      }
      hk[i] = k; hv[i] = vv;
    }
    return v;
  };
  d[s] = 0; push(0, s);
  while (hk.length) {
    const k0 = hk[0];
    const u = pop();
    if (k0 > d[u]) continue;
    for (let k = adjStart[u]; k < adjStart[u + 1]; k++) {
      const v = adjTo[k];
      const dv = d[u] + elen[adjEdge[k]];
      if (dv < d[v] && dv <= limit) { d[v] = dv; push(dv, v); }
    }
  }
  return d;
}

// ---------------------------------------------------------------- 最短路（A*、曲がりの罰則つき）

function turnCost(a) {
  // a: 0〜π。まっすぐ 0、直角 25m、Uターン 25m×2 + 300m
  if (a < Math.PI / 6) return 0;
  let c = 25 * (a / (Math.PI / 2));
  if (a > (5 * Math.PI) / 6) c += 300;
  return c;
}

function angDiff(a, b) {
  let d = Math.abs(a - b) % (2 * Math.PI);
  return d > Math.PI ? 2 * Math.PI - d : d;
}

// 返り値：[{e, fwd}]（s から t へ）。たどり着けなければ null
function astar(graph, s, t, w, reuseFactor, nearStartPenalty) {
  const { x, y, eu, adjStart, adjEdge, adjTo, bearU, bearV } = graph;
  const ws = graph._ws;
  const { g, pe, stamp, closed, used, nearUsed } = ws;
  const cur = ++ws.cur;
  const uStamp = ws.usedStamp;
  let hk = ws.heapK, hv = ws.heapV, hn = 0;
  const tx = x[t], ty = y[t];

  const push = (k, v) => {
    if (hn === hk.length) {
      const nk = new Float64Array(hk.length * 2); nk.set(hk); hk = ws.heapK = nk;
      const nv = new Int32Array(hv.length * 2); nv.set(hv); hv = ws.heapV = nv;
    }
    let i = hn++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hk[p] < k || (hk[p] === k && hv[p] <= v)) break;
      hk[i] = hk[p]; hv[i] = hv[p]; i = p;
    }
    hk[i] = k; hv[i] = v;
  };
  const pop = () => {
    const v = hv[0];
    const k = hk[--hn], vv = hv[hn];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= hn) break;
      if (c + 1 < hn && (hk[c + 1] < hk[c] || (hk[c + 1] === hk[c] && hv[c + 1] < hv[c]))) c++;
      if (k < hk[c] || (k === hk[c] && vv <= hv[c])) break;
      hk[i] = hk[c]; hv[i] = hv[c]; i = c;
    }
    hk[i] = k; hv[i] = vv;
    return v;
  };

  stamp[s] = cur; g[s] = 0; pe[s] = -1;
  push(Math.hypot(tx - x[s], ty - y[s]), s);
  let found = false;
  while (hn) {
    const u = pop();
    if (closed[u] === cur) continue;
    closed[u] = cur;
    if (u === t) { found = true; break; }
    const gu = g[u];
    const p = pe[u];
    let hin = NaN; // u に入ってきた向き
    if (p >= 0) hin = (eu[p] === u ? bearU[p] : bearV[p]) + Math.PI;
    for (let k = adjStart[u]; k < adjStart[u + 1]; k++) {
      const e = adjEdge[k];
      if (e === p) {
        // 来た道をそのまま戻るのは、行き止まりの時だけ
        if (adjStart[u + 1] - adjStart[u] > 1) continue;
      }
      const v = adjTo[k];
      if (closed[v] === cur) continue;
      let c = w[e];
      if (used[e] === uStamp || nearUsed[e] === uStamp) {
        c *= nearStartPenalty[e] ? NEAR_REUSE_FACTOR : reuseFactor;
      }
      if (p >= 0) c += turnCost(angDiff(hin, eu[e] === u ? bearU[e] : bearV[e]));
      const gv = gu + c;
      if (stamp[v] !== cur || gv < g[v]) {
        stamp[v] = cur; g[v] = gv; pe[v] = e;
        push(gv + Math.hypot(tx - x[v], ty - y[v]), v);
      }
    }
  }
  ws.heapK = hk; ws.heapV = hv;
  if (!found) return null;
  const path = [];
  let v = t;
  while (v !== s) {
    const e = pe[v];
    const u = graph.eu[e] === v ? graph.ev[e] : graph.eu[e];
    path.push({ e, fwd: graph.eu[e] === u });
    v = u;
  }
  path.reverse();
  return path;
}

// ---------------------------------------------------------------- 周回の組み立てと評価

// 辺の形 a に沿って 10m おきに、中点が TWIN_M より近い辺に印をつける（上下線が分かれた道の片方など）
function markNear(graph, a, st) {
  const { midGrid, emidX, emidY } = graph;
  const nearUsed = graph._ws.nearUsed;
  const r2 = TWIN_M * TWIN_M;
  for (let i = 2; i < a.length; i += 2) {
    const x0 = a[i - 2], y0 = a[i - 1], x1 = a[i], y1 = a[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 10));
    for (let k = 0; k <= n; k++) {
      const px = x0 + ((x1 - x0) * k) / n, py = y0 + ((y1 - y0) * k) / n;
      const ci = Math.floor(px / TWIN_M), cj = Math.floor(py / TWIN_M);
      for (let p = ci - 1; p <= ci + 1; p++) {
        for (let q = cj - 1; q <= cj + 1; q++) {
          const c = midGrid.get(cellKey(p, q));
          if (!c) continue;
          for (const e of c) if ((emidX[e] - px) ** 2 + (emidY[e] - py) ** 2 < r2) nearUsed[e] = st;
        }
      }
    }
  }
}

// 重複の割合（形で測る）：ルートを 10m おきの点にし、道のりで 80m 以上離れた別の部分が
// TWIN_M より近くにある点の割合。同じ辺の往復だけでなく、上下線が分かれた道の往復も数える
function geoOverlap(graph, start, seq) {
  const P = [];
  let px = graph.x[start], py = graph.y[start];
  P.push(px, py);
  const STEP = 10;
  for (const st of seq) {
    const a = graph.epts[st.e];
    const nPts = a.length / 2;
    for (let q = 1; q < nPts; q++) {
      const idx = st.fwd ? q : nPts - 1 - q;
      const tx = a[2 * idx], ty = a[2 * idx + 1];
      const l = Math.hypot(tx - px, ty - py);
      const n = Math.max(1, Math.round(l / STEP));
      for (let k = 1; k <= n; k++) P.push(px + ((tx - px) * k) / n, py + ((ty - py) * k) / n);
      px = tx; py = ty;
    }
  }
  // 点ごとの道のり
  const N = P.length / 2;
  const s = new Float64Array(N);
  for (let i = 1; i < N; i++) s[i] = s[i - 1] + Math.hypot(P[2 * i] - P[2 * i - 2], P[2 * i + 1] - P[2 * i - 1]);
  const total = s[N - 1] || 1;
  const grid = new Map();
  for (let i = 0; i < N; i++) {
    const key = cellKey(Math.floor(P[2 * i] / TWIN_M), Math.floor(P[2 * i + 1] / TWIN_M));
    let c = grid.get(key);
    if (!c) grid.set(key, (c = []));
    c.push(i);
  }
  const sx = graph.x[start], sy = graph.y[start];
  const r2 = TWIN_M * TWIN_M;
  let all = 0, far = 0;
  for (let i = 0; i < N; i++) {
    const xi = P[2 * i], yi = P[2 * i + 1];
    const ci = Math.floor(xi / TWIN_M), cj = Math.floor(yi / TWIN_M);
    let hit = false;
    for (let a = ci - 1; a <= ci + 1 && !hit; a++) {
      for (let b = cj - 1; b <= cj + 1 && !hit; b++) {
        const c = grid.get(cellKey(a, b));
        if (!c) continue;
        for (const j of c) {
          let ds = Math.abs(s[i] - s[j]);
          ds = Math.min(ds, total - ds);
          if (ds < 80) continue;
          if ((P[2 * j] - xi) ** 2 + (P[2 * j + 1] - yi) ** 2 < r2) { hit = true; break; }
        }
      }
    }
    if (hit) {
      all++;
      if (Math.hypot(xi - sx, yi - sy) > NEAR_START_M) far++;
    }
  }
  return { all: all / N, far: far / N };
}

function buildLoop(graph, waypoints, w, nearStart) {
  const ws = graph._ws;
  ws.usedStamp++;
  const seq = [];
  for (let i = 0; i + 1 < waypoints.length; i++) {
    const a = waypoints[i], b = waypoints[i + 1];
    if (a === b) continue;
    const leg = astar(graph, a, b, w, REUSE_FACTOR, nearStart);
    if (!leg) return null;
    for (const st of leg) { ws.used[st.e] = ws.usedStamp; seq.push(st); }
    if (i + 2 < waypoints.length) for (const st of leg) markNear(graph, graph.epts[st.e], ws.usedStamp);
  }
  // 中継点で同じ辺を行って戻るだけの「ひげ」を取る
  const out = [];
  for (const st of seq) {
    const last = out[out.length - 1];
    if (last && last.e === st.e && last.fwd !== st.fwd) out.pop();
    else out.push(st);
  }
  return out.length ? out : null;
}

function evaluate(graph, start, seq) {
  const { elen, erank, eu, ev, x, y, bearU, bearV } = graph;
  let total = 0, known = 0, viewSum = 0;
  const count = new Map();
  for (const st of seq) {
    const L = elen[st.e];
    total += L;
    if (!Number.isNaN(erank[st.e])) { known += L; viewSum += erank[st.e] * L; }
    count.set(st.e, (count.get(st.e) || 0) + 1);
  }
  let overlapAll = 0, overlapFar = 0;
  for (const [e, c] of count) {
    if (c < 2) continue;
    const L = elen[e] * c;
    overlapAll += L;
    const du = Math.hypot(x[eu[e]] - x[start], y[eu[e]] - y[start]);
    const dv = Math.hypot(x[ev[e]] - x[start], y[ev[e]] - y[start]);
    if (Math.max(du, dv) > NEAR_START_M) overlapFar += L;
  }
  // 曲がる回数（45°より大きく向きを変えたノードの数）
  let turns = 0;
  for (let i = 1; i < seq.length; i++) {
    const p = seq[i - 1], q = seq[i];
    const node = p.fwd ? ev[p.e] : eu[p.e];
    const hin = (eu[p.e] === node ? bearU[p.e] : bearV[p.e]) + Math.PI;
    const hout = eu[q.e] === node ? bearU[q.e] : bearV[q.e];
    if (angDiff(hin, hout) > Math.PI / 4) turns++;
  }
  const viewScore = known > 0 ? viewSum / known : null;
  const viewImputed = (viewSum + UNKNOWN_RANK * (total - known)) / total;
  return {
    distanceM: total,
    viewScore,
    viewImputed,
    unknownRatio: total > 0 ? (total - known) / total : 0,
    edgeOverlapRatio: overlapAll / total, // 同じ辺を2回以上通る長さの割合
    // 重複の割合。はじめは辺だけで測り、withGeo() で形で測った値（並んだ別の辺も含む）と大きい方にする
    overlapRatio: overlapAll / total,
    overlapFarRatio: overlapFar / total,
    overlapNearRatio: (overlapAll - overlapFar) / total,
    geo: false,
    turnsPerKm: turns / (total / 1000),
  };
}

function objective(ev, D, useView) {
  const dev = Math.abs(ev.distanceM - D) / D;
  let j = 0;
  if (dev > TOL) j -= 1000 + 1000 * dev; // 許容外は最後の手段
  j -= 60 * Math.max(0, dev - 0.07);
  j -= 150 * ev.overlapFarRatio;
  j -= 80 * Math.max(0, ev.overlapNearRatio - 0.1); // 出発点付近の重複は 10% まで大目に見る
  j -= 1.5 * Math.max(0, ev.turnsPerKm - 8);
  if (useView) j += ev.viewImputed;
  return j;
}

function climbOf(graph, start, seq) {
  const el = graph.elev;
  if (!el) return null;
  let prev = el[start];
  let climb = 0, any = prev !== null && prev !== undefined;
  for (const st of seq) {
    const v = st.fwd ? graph.ev[st.e] : graph.eu[st.e];
    const h = el[v];
    if (h === null || h === undefined) continue;
    any = true;
    if (prev !== null && prev !== undefined && h > prev) climb += h - prev;
    prev = h;
  }
  return any ? Math.round(climb) : null;
}

function coordsOf(graph, start, seq) {
  const out = [graph.nodesLL[start].slice()];
  for (const st of seq) {
    const raw = graph.edgesRaw[st.e];
    const shape = raw[5] || [];
    if (st.fwd) {
      for (const p of shape) out.push(p.slice());
      out.push(graph.nodesLL[raw[1]].slice());
    } else {
      for (let i = shape.length - 1; i >= 0; i--) out.push(shape[i].slice());
      out.push(graph.nodesLL[raw[0]].slice());
    }
  }
  return out;
}

// 1つの長さ D（m）について候補をすべて作る
// w：辺の重み。snapView：中継点を見晴らしのいいノードに寄せるか
function candidatesFor(graph, start, D, w, snapView) {
  const useView = snapView;
  const { x, y, eu, ev, m } = graph;
  const sx = x[start], sy = y[start];
  // 出発点の近くの辺（ここの重複は大目に見る）
  const nearStart = new Uint8Array(m);
  for (let e = 0; e < m; e++) {
    const du = Math.hypot(x[eu[e]] - sx, y[eu[e]] - sy);
    const dv = Math.hypot(x[ev[e]] - sx, y[ev[e]] - sy);
    if (Math.max(du, dv) <= NEAR_START_M) nearStart[e] = 1;
  }
  const cands = [];
  const maxNet = 0.5 * D * (1 + TOL); // 長さ D の周回に乗るノードは、道のりで D/2 より近い
  const dnet = netDistances(graph, start, maxNet);
  let circuity = useView ? 1.35 : 1.25; // 道のり ÷ 多角形の周長（作りながら学ぶ）
  const circSamples = [];
  for (const k of POLYGONS) {
    for (let b = 0; b < BEARINGS; b++) {
      const theta = (2 * Math.PI * b) / BEARINGS;
      let r = D / (circuity * 2 * k * Math.sin(Math.PI / k));
      for (let tr = 0; tr < MAX_TRIES; tr++) {
        // 円の中心と、円の上の中継点
        const cx = sx + r * Math.cos(theta), cy = sy + r * Math.sin(theta);
        const side = 2 * r * Math.sin(Math.PI / k);
        const wps = [start];
        for (let i = 1; i < k; i++) {
          const phi = theta + Math.PI + (2 * Math.PI * i) / k;
          const px = cx + r * Math.cos(phi), py = cy + r * Math.sin(phi);
          const wp = pickWaypoint(graph, px, py, Math.max(60, Math.min(350, 0.3 * side)), useView, dnet, maxNet);
          if (wp >= 0 && wp !== wps[wps.length - 1]) wps.push(wp);
        }
        wps.push(start);
        const seq = wps.length >= 3 ? buildLoop(graph, wps, w, nearStart) : null;
        if (!seq) { r *= 1.4; continue; } // 中継点が足りない：円を大きくして作り直す
        const ev_ = evaluate(graph, start, seq);
        const poly = 2 * k * r * Math.sin(Math.PI / k);
        circSamples.push(ev_.distanceM / poly);
        cands.push({ seq, ev: ev_, k, b, r, wps });
        const ratio = D / ev_.distanceM;
        if (Math.abs(1 - ratio) <= 0.05) break;
        r *= Math.min(2, Math.max(0.5, ratio));
      }
      if (circSamples.length >= 3) {
        const s = circSamples.slice().sort((a, c) => a - c);
        circuity = Math.min(2.2, Math.max(1.1, s[s.length >> 1]));
      }
    }
  }
  return cands;
}

// 形での重複は手間がかかるので、辺だけで測った点数（形を足すと下がるだけなので上限になる）の
// 高い順に形を足して測り、次の上限が今の最良より低くなったら止める
function pickBest(graph, start, cands, D, useView) {
  const order = cands.map((c) => ({ c, ub: objective(c.ev, D, useView) })).sort((a, b) => b.ub - a.ub);
  let best = null, bestJ = -Infinity;
  for (const { c, ub } of order) {
    if (ub <= bestJ) break;
    withGeo(graph, start, c);
    const j = objective(c.ev, D, useView);
    if (j > bestJ) { bestJ = j; best = c; }
  }
  return best;
}

function withGeo(graph, start, c) {
  if (c.ev.geo) return;
  const g = geoOverlap(graph, start, c.seq);
  const ev_ = c.ev;
  ev_.overlapRatio = Math.max(ev_.overlapRatio, g.all);
  ev_.overlapFarRatio = Math.max(ev_.overlapFarRatio, g.far);
  ev_.overlapNearRatio = Math.max(ev_.overlapNearRatio, g.all - g.far);
  ev_.geo = true;
}

function toResult(graph, start, best, minutes, speed) {
  const ev_ = best.ev;
  return {
    minutes,
    distanceM: Math.round(ev_.distanceM),
    durationMin: Math.round(ev_.distanceM / speed),
    viewScore: ev_.viewScore === null ? null : Math.round(ev_.viewScore * 10) / 10,
    unknownRatio: Math.round(ev_.unknownRatio * 1000) / 1000,
    climbM: climbOf(graph, start, best.seq),
    coords: coordsOf(graph, start, best.seq),
    edgeIds: best.seq.map((st) => st.e),
    // 以下は CONTRACT の外の補足（使わなくてよい）
    overlapRatio: Math.round(ev_.overlapRatio * 1000) / 1000,
    overlapFarRatio: Math.round(ev_.overlapFarRatio * 1000) / 1000,
    startNode: start,
  };
}

// ---------------------------------------------------------------- 公開

export function suggestLoops(graph, lonlat, opts = {}) {
  const minutesList = opts.minutes || [15, 30, 60];
  const speed = opts.speed || SPEED_DEFAULT;
  const useView = !opts.ignoreView; // ignoreView は比べるため（見晴らしを考えない周回）
  const start = nearestNode(graph, lonlat);
  if (start < 0) return [];
  const out = [];
  for (const minutes of minutesList.slice(0, 3)) {
    const D = minutes * speed;
    // 見晴らしを考えるときは、重みの強さを変えた3通りの候補をまとめて比べる
    const cands = useView
      ? [
        ...candidatesFor(graph, start, D, graph.wView, true),
        ...candidatesFor(graph, start, D, graph.wMid, true),
        ...candidatesFor(graph, start, D, graph.wPlain, false),
      ]
      : candidatesFor(graph, start, D, graph.wPlain, false);
    const best = pickBest(graph, start, cands, D, useView);
    if (best) out.push(toResult(graph, start, best, minutes, speed));
  }
  return out;
}

// テスト用（CONTRACT の外）：1つの長さの候補をすべて、評価つきで返す
export function _debugCandidates(graph, lonlat, minutes, { speed = SPEED_DEFAULT, ignoreView = false } = {}) {
  const start = nearestNode(graph, lonlat);
  const D = minutes * speed;
  const cands = ignoreView
    ? candidatesFor(graph, start, D, graph.wPlain, false)
    : candidatesFor(graph, start, D, graph.wView, true);
  for (const c of cands) withGeo(graph, start, c);
  return cands.map((c) => ({ ...c.ev, k: c.k, bearing: c.b * (360 / BEARINGS) }));
}
