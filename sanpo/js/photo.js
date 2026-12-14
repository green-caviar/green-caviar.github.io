// ルートの写真：ルートの中で見晴らしの順位が高い辺から順に、その近く（約25m）で撮られた Mapillary の写真を探す。
// 歩く人の写真を優先する：同じ撮影の連なり（sequence）を少し広い範囲（約130m）で見て、前後の写真の間の速さの上位2割の値が
// 歩く速さ（2.5m/s 以下）なら「歩き」（信号待ちの車をはじくため、中央値でなく上位の値で見る）、
// 速ければ車とみなして使わない。速さがわからない写真（連なりに1枚だけ）は、歩きの写真がどこにもないときだけ使う。
// 見つからなければ null（カードはルートの形の絵にする）。トークンは site/mapillary_token.txt（git に入れない）。
const TOKEN_URL = new URL('../mapillary_token.txt', import.meta.url).href;
const API = 'https://graph.mapillary.com/images';
const FIELDS = 'id,thumb_1024_url,captured_at,is_pano,creator,sequence,geometry';
const WALK_MAX = 2.5; // m/s
const NEAR = 0.00025; // 度（約25m）：写真を選ぶ範囲
const WIDE = 0.0012; // 度（約130m）：速さを測る範囲
const TRY_EDGES = 10;

let tokenP = null;
const token = () => (tokenP ??= fetch(TOKEN_URL).then((r) => (r.ok ? r.text() : '')).then((t) => t.trim()).catch(() => ''));

const edgeCache = new Map(); // `${areaId}:${edge}` → Promise<photo|null>

function midpoint(json, e) {
  const [u, v, , , , shape] = json.edges[e];
  const pts = [json.nodes[u], ...(shape || []), json.nodes[v]];
  return pts[Math.floor(pts.length / 2)];
}

function speedOf(xs) {
  const sp = [];
  for (let i = 1; i < xs.length; i++) {
    const [lo1, la1] = xs[i - 1].geometry.coordinates;
    const [lo2, la2] = xs[i].geometry.coordinates;
    const dt = (xs[i].captured_at - xs[i - 1].captured_at) / 1000;
    const m = Math.hypot((lo2 - lo1) * 111320 * Math.cos((la1 * Math.PI) / 180), (la2 - la1) * 110574);
    if (dt > 0 && dt < 60) sp.push(m / dt);
  }
  if (!sp.length) return null;
  sp.sort((a, b) => a - b);
  return sp[Math.min(sp.length - 1, Math.floor(sp.length * 0.8))];
}

// 近くの写真を「歩き」「不明」に分けて、それぞれ新しい1枚（車は捨てる）
async function photoNear(tok, [lon, lat]) {
  const box = (r) => [lon - r, lat - r, lon + r, lat + r].map((x) => x.toFixed(6)).join(',');
  const get = (fields, r, limit) => fetch(`${API}?access_token=${encodeURIComponent(tok)}&fields=${fields}&bbox=${box(r)}&limit=${limit}`)
    .then((x) => (x.ok ? x.json() : { data: [] })).then((j) => j.data || []);
  const [near, wide] = await Promise.all([get(FIELDS, NEAR, 100), get('sequence,captured_at,geometry', WIDE, 2000)]);
  if (!near.length) return { walk: null, unknown: null };
  const bySeq = (list) => {
    const m = new Map();
    for (const d of list) {
      if (!d.geometry || !d.captured_at) continue;
      if (!m.has(d.sequence)) m.set(d.sequence, []);
      m.get(d.sequence).push(d);
    }
    for (const xs of m.values()) xs.sort((a, b) => a.captured_at - b.captured_at);
    return m;
  };
  const seqs = bySeq(near);
  const wideSeqs = bySeq(wide);
  const pick = { walk: null, unknown: null };
  for (const xs of seqs.values()) {
    const v = speedOf(wideSeqs.get(xs[0].sequence) || xs);
    const kind = v === null ? 'unknown' : v <= WALK_MAX ? 'walk' : null;
    if (!kind) continue;
    for (const d of xs) {
      if (d.is_pano || !d.thumb_1024_url) continue;
      if (!pick[kind] || d.captured_at > pick[kind].captured_at) pick[kind] = d;
    }
  }
  const out = (d, kind) => d && ({ id: d.id, url: d.thumb_1024_url, by: d.creator?.username || '', at: d.captured_at, kind, page: `https://www.mapillary.com/app/?pKey=${d.id}` });
  return { walk: out(pick.walk, 'walk'), unknown: out(pick.unknown, 'unknown') };
}

/** ルート1本の写真。見晴らしの高い辺から順に探す。used にある写真（ほかのカードで使った写真）は使わない */
export async function routePhoto(json, route, used = new Set()) {
  const tok = await token();
  if (!tok || !json || !route?.edgeIds) return null;
  const seen = new Set();
  const order = route.edgeIds
    .filter((e) => (seen.has(e) ? false : seen.add(e)))
    .filter((e) => json.edges[e][4] !== null && json.edges[e][4] !== undefined)
    .sort((a, b) => json.edges[b][4] - json.edges[a][4])
    .slice(0, TRY_EDGES);
  // まとめて問い合わせ、見晴らしの高い順に結果を見る
  const asks = order.map((e) => {
    const key = `${json.id}:${e}`;
    if (!edgeCache.has(key)) edgeCache.set(key, photoNear(tok, midpoint(json, e)).catch(() => ({ walk: null, unknown: null })));
    return edgeCache.get(key);
  });
  let fallback = null;
  for (const ask of asks) {
    const p = await ask;
    if (p.walk && !used.has(p.walk.id)) return p.walk;
    if (p.unknown && !used.has(p.unknown.id)) fallback ??= p.unknown;
  }
  return fallback;
}
