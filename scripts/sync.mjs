// Musicbox listening collector. Runs on GitHub Actions every 30 minutes.
// For each person who turned on background sync in the app, it reads their
// last 50 Spotify plays and adds them to their private history in Firestore.
const CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const UIDS = (process.env.UIDS || '').split(',').map(x => x.trim()).filter(Boolean);
const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/^the /, '');
const ED = 'deluxe|complete|remaster(?:ed)?|edition|expanded|anniversary|bonus|extended|special|collector|reissue|super|platinum|explicit|mono|stereo';
const EDRE = new RegExp('\\s*[\\(\\[][^\\)\\]]*\\b(?:' + ED + ')\\b[^\\)\\]]*[\\)\\]]|\\s+-\\s+[^-]*\\b(?:' + ED + ')\\b.*$', 'ig');
const albBase = t => { const b = String(t || '').replace(EDRE, '').trim(); return b || String(t || ''); };
const albKey = (t, a) => norm(albBase(t) + '|' + a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function makeDb() {
  if (process.env.MOCK) return globalThis.__mockDb;
  const admin = (await import('firebase-admin')).default;
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
  const fs = admin.firestore();
  return {
    async get(path) { const d = await fs.doc(path).get(); return d.exists ? d.data() : null; },
    async set(path, data, merge) { await fs.doc(path).set(data, { merge: !!merge }); },
    async list(path) { return (await fs.collection(path).get()).docs.map(d => d.data()); }
  };
}

async function spotifyToken(db, base, auth) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: auth.refresh }).toString()
  });
  if (!r.ok) throw new Error('token ' + r.status);
  const j = await r.json();
  if (j.refresh_token && j.refresh_token !== auth.refresh) await db.set(`${base}/musicboxMeta/spotifyAuth`, { refresh: j.refresh_token }, true);
  return j.access_token;
}
async function sp(tok, url, params) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url + '?' + new URLSearchParams(params), { headers: { Authorization: 'Bearer ' + tok } });
    if (r.status === 429) { await sleep((+r.headers.get('retry-after') || 2) * 1000 + 300); continue; }
    if (r.status === 204) return {};
    if (!r.ok) throw new Error('spotify ' + r.status);
    return r.json();
  }
  throw new Error('spotify 429');
}
const cp = t => ({ id: t.id || '', n: t.name || '', a: (t.artists || []).map(x => x.name), i: (t.artists || []).map(x => x.id), b: (t.album || {}).name || '', bi: (t.album || {}).id || '', c: (((t.album || {}).images || [])[1] || ((t.album || {}).images || [])[0] || {}).url || '' });

/* Background genre lookups: artists first, then albums, using Spotify and MusicBrainz.
   A queue of your most played artists and albums is kept in Firestore and rebuilt weekly. */
const MB_HEAD = { 'User-Agent': 'Musicbox/1.0 ( https://github.com/AnnoyingKay/Musicbox )', Accept: 'application/json' };
async function mbGet(url) {
  for (let i = 0; i < 2; i++) {
    const r = await fetch(url, { headers: MB_HEAD });
    if (r.status === 503 || r.status === 429) { if (i === 0) { await sleep(5000); continue; } throw new Error('MB' + r.status); }
    if (!r.ok) throw new Error('MB' + r.status);
    return r.json();
  }
  throw new Error('MB busy');
}
const luc = t => String(t || '').replace(/[\\"+\-!(){}\[\]^~*?:\/&|]/g, ' ').replace(/\s+/g, ' ').trim();
const topTags = a => (a.tags || []).slice().sort((x, y) => (y.count || 0) - (x.count || 0)).slice(0, 3).map(x => String(x.name).toLowerCase());
async function mbArtist(name) {
  const j = await mbGet('https://musicbrainz.org/ws/2/artist/?fmt=json&limit=3&query=' + encodeURIComponent('artist:"' + luc(name) + '"'));
  const k = norm(name), a = (j.artists || []).find(x => norm(x.name) === k && (x.score || 0) >= 90);
  return a ? topTags(a) : [];
}
async function mbAlbum(album, artist) {
  const j = await mbGet('https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=3&query=' + encodeURIComponent('releasegroup:"' + luc(album) + '" AND artist:"' + luc(artist) + '"'));
  const k = norm(album), a = (j['release-groups'] || []).find(x => norm(x.title) === k && (x.score || 0) >= 90);
  return a ? topTags(a) : [];
}
const QCAP = 3000, T = '\t';
async function buildQueues(db, base) {
  const docs = await db.list(`${base}/musicboxDays`), ac = new Map(), bc = new Map();
  for (const d of docs) for (const p of (d.plays || [])) {
    (p.a || []).forEach((n, i) => { const k = norm(n); if (!k) return; const e = ac.get(k); if (e) e.c++; else ac.set(k, { c: 1, n, id: (p.i || [])[i] || '' }); });
    if (p.b) { const a0 = (p.a || [])[0] || '', k = albKey(p.b, a0); if (!k) continue; const e = bc.get(k); if (e) e.c++; else bc.set(k, { c: 1, n: albBase(p.b), a: a0 }); }
  }
  const artists = [...ac].sort((x, y) => y[1].c - x[1].c).slice(0, QCAP).map(([k, v]) => [k, v.n, v.id].join(T));
  const albums = [...bc].sort((x, y) => y[1].c - x[1].c).slice(0, QCAP).map(([k, v]) => [k, v.n, v.a].join(T));
  await db.set(`${base}/musicboxMeta/genreQueue`, { at: Date.now(), list: artists });
  await db.set(`${base}/musicboxMeta/albumQueue`, { at: Date.now(), list: albums });
  return { artists, albums };
}
async function catchUp(db, base, tok, budget) {
  const t0 = Date.now(), used = () => Date.now() - t0;
  let qa = await db.get(`${base}/musicboxMeta/genreQueue`), qb = await db.get(`${base}/musicboxMeta/albumQueue`), artists, albums;
  if (!qa || !qb || Date.now() - (qa.at || 0) > 7 * 864e5) ({ artists, albums } = await buildQueues(db, base));
  else { artists = qa.list || []; albums = qb.list || []; }
  const gm = ((await db.get(`${base}/musicboxMeta/genres`)) || {}).m || {}, am = ((await db.get(`${base}/musicboxMeta/albumGenres`)) || {}).m || {};
  const aTodo = artists.map(x => x.split(T)).filter(([k]) => k && (!gm[k] || gm[k][0] === 'unknown'));
  const bTodo = albums.map(x => x.split(T)).filter(([k]) => k && !am[k]);
  const errs = {}; let aDone = 0, aFound = 0, bDone = 0, bFound = 0, bad = 0, spTried = 0, spHit = 0; const ng = {}, nb = {};
  for (const [k, name, id] of aTodo) {
    if (used() > budget * 0.6 || bad >= 3) break;
    let g = [];
    try {
      if (id && (spTried < 12 || spHit > 0)) { try { g = (await sp(tok, 'https://api.spotify.com/v1/artists/' + id, {})).genres || []; spTried++; if (g.length) spHit++; } catch (e) {} await sleep(150); }
      if (!g.length) { g = await mbArtist(name); await sleep(1100); }
      ng[k] = g.length ? g.slice(0, 3) : ['none']; aDone++; if (g.length) aFound++; bad = 0;
      if (aDone % 25 === 0) await db.set(`${base}/musicboxMeta/genres`, { m: ng }, true);
    } catch (e) { errs[e.message] = (errs[e.message] || 0) + 1; if (/^MB4\d\d$/.test(e.message) && !/^MB429$/.test(e.message)) { ng[k] = ['none']; aDone++; } else { bad++; await sleep(2000); } }
  }
  if (aDone) await db.set(`${base}/musicboxMeta/genres`, { m: ng }, true);
  bad = 0;
  for (const [k, name, art] of bTodo) {
    if (used() > budget || bad >= 3) break;
    try {
      const g = await mbAlbum(name, art); await sleep(1100);
      nb[k] = g.length ? g.slice(0, 3) : ['none']; bDone++; if (g.length) bFound++; bad = 0;
      if (bDone % 25 === 0) await db.set(`${base}/musicboxMeta/albumGenres`, { m: nb }, true);
    } catch (e) { errs[e.message] = (errs[e.message] || 0) + 1; if (/^MB4\d\d$/.test(e.message) && !/^MB429$/.test(e.message)) { nb[k] = ['none']; bDone++; } else { bad++; await sleep(2000); } }
  }
  if (bDone) await db.set(`${base}/musicboxMeta/albumGenres`, { m: nb }, true);
  const aLeft = aTodo.length - aDone, bLeft = bTodo.length - bDone;
  await db.set(`${base}/musicboxMeta/genreJob`, { at: Date.now(), artists: aDone, artistsFound: aFound, artistsLeft: aLeft, albums: bDone, albumsFound: bFound, albumsLeft: bLeft });
  if (Object.keys(errs).length) console.log(base, 'genre errors:', JSON.stringify(errs), 'time used', Math.round(used() / 1000) + 's');
  console.log(base, 'genres: artists', aDone, 'looked up,', aLeft, 'left; albums', bDone, 'looked up,', bLeft, 'left');
}

async function one(db, uid) {
  const base = `users/${uid}`;
  const auth = await db.get(`${base}/musicboxMeta/spotifyAuth`);
  if (!auth || !auth.enabled || !auth.refresh) { console.log(uid, 'background sync is off'); return; }
  let tok;
  try { tok = await spotifyToken(db, base, auth); }
  catch (e) { await db.set(`${base}/musicboxMeta/spotifyAuth`, { error: 'Spotify sign in expired. Turn background sync off and on again in the app.', ranAt: Date.now() }, true); console.log(uid, e.message); return; }
  const meta = (await db.get(`${base}/musicboxMeta/sync`)) || {};
  const after = meta.last || 0, prm = { limit: '50' }; if (after) prm.after = String(after);
  const rp = await sp(tok, 'https://api.spotify.com/v1/me/player/recently-played', prm);
  const items = (rp.items || []).filter(x => x && x.track && x.track.name);
  const byDay = new Map();
  items.forEach(x => { const ts = Date.parse(x.played_at), p = { ts, ...cp(x.track), d: x.track.duration_ms || 0 }; const k = dayKey(new Date(ts)); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(p); });
  let added = 0;
  for (const [k, ps] of byDay) {
    const doc = await db.get(`${base}/musicboxDays/${k}`), cur = doc ? (doc.plays || []) : [], out = cur.slice();
    let n = 0;
    for (const p of ps) { if (out.some(x => x.n === p.n && Math.abs(x.ts - p.ts) < 120000)) continue; out.push(p); n++; }
    if (n) { out.sort((a, b) => a.ts - b.ts); await db.set(`${base}/musicboxDays/${k}`, { day: k, plays: out }); added += n; }
  }
  const last = items.reduce((m, x) => Math.max(m, Date.parse(x.played_at)), after);
  const mn = [...byDay.keys()].sort()[0], upd = { last, syncedAt: Date.now(), by: 'github' };
  if (mn && (!meta.first || mn < meta.first)) upd.first = mn;
  await db.set(`${base}/musicboxMeta/sync`, upd, true);

  // genres for artists seen in these plays (up to 20 per run)
  const gdoc = (await db.get(`${base}/musicboxMeta/genres`)) || {}, gm = gdoc.m || {}, newG = {};
  const seen = new Map();
  items.forEach(x => (x.track.artists || []).forEach(a => { const k = norm(a.name); if (k && !gm[k] && !seen.has(k)) seen.set(k, a.id); }));
  for (const [k, id] of [...seen].slice(0, 20)) {
    try { const a = await sp(tok, 'https://api.spotify.com/v1/artists/' + id, {}); newG[k] = (a.genres || []).length ? a.genres : ['unknown']; } catch (e) { break; }
    await sleep(150);
  }
  if (Object.keys(newG).length) await db.set(`${base}/musicboxMeta/genres`, { m: newG }, true);

  // one top-lists snapshot per day
  const today = dayKey(new Date());
  if (!(await db.get(`${base}/musicboxTop/${today}`))) {
    try {
      const snap = { at: Date.now(), day: today };
      for (const rng of ['short', 'medium', 'long']) {
        const tr = (await sp(tok, 'https://api.spotify.com/v1/me/top/tracks', { time_range: rng + '_term', limit: '50' })).items || [];
        const ar = (await sp(tok, 'https://api.spotify.com/v1/me/top/artists', { time_range: rng + '_term', limit: '50' })).items || [];
        snap[rng] = { t: tr.map(cp), a: ar.map(a => ({ id: a.id, n: a.name, g: a.genres || [], c: ((a.images || [])[1] || (a.images || [])[0] || {}).url || '' })) };
      }
      await db.set(`${base}/musicboxTop/${today}`, snap);
    } catch (e) { console.log(uid, 'top lists skipped:', e.message); }
  }
  await db.set(`${base}/musicboxMeta/spotifyAuth`, { ranAt: Date.now(), error: '', lastAdded: added }, true);
  console.log(uid, 'added', added, items.length >= 50 && after ? '(may have missed some)' : '');
  try { await catchUp(db, base, tok, +process.env.GENRE_BUDGET_MS || 150000); } catch (e) { console.log(uid, 'genre catch-up skipped:', e.message); }
}

const db = await makeDb();
let failed = 0;
for (const uid of UIDS) { try { await one(db, uid); } catch (e) { failed++; console.log(uid, 'failed:', e.message); } }
if (failed === UIDS.length && UIDS.length) process.exit(1);
