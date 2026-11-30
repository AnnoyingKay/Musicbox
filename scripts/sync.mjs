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

/* Background genre lookups. A queue of your most played artists and albums is kept in Firestore
   (rebuilt weekly). Each name is tried on several sources in turn; a source that keeps failing is
   skipped for the rest of the run, so one blocked site does not stall the job.
   Artists: Spotify, Last.fm (if LASTFM_KEY is set), MusicBrainz, Apple. Albums: Last.fm, MusicBrainz, Deezer. */
const UA = { 'User-Agent': 'Musicbox/1.0 ( https://github.com/AnnoyingKay/Musicbox )', Accept: 'application/json' };
const LASTFM = process.env.LASTFM_KEY || '';
async function jget(url, headers) {
  const r = await fetch(url, { headers: headers || UA, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP' + r.status);
  return r.json();
}
const luc = t => String(t || '').replace(/[\\"+\-!(){}\[\]^~*?:\/&|]/g, ' ').replace(/\s+/g, ' ').trim();
const topTags = a => (a.tags || []).slice().sort((x, y) => (y.count || 0) - (x.count || 0)).slice(0, 3).map(x => String(x.name).toLowerCase());
const JUNK = /^(seen live|favorites?|favourites?|albums? i own|my music|under 2000 listeners|spotify|\d{4}s?)$/i;
const lfTags = j => ((j.toptags || {}).tag || []).filter(t => !JUNK.test(t.name) && (+t.count || 0) >= 20).slice(0, 3).map(t => String(t.name).toLowerCase());
const SRC = {
  async lfArtist(name) { return lfTags(await jget('https://ws.audioscrobbler.com/2.0/?method=artist.gettoptags&autocorrect=0&format=json&api_key=' + LASTFM + '&artist=' + encodeURIComponent(name))); },
  async lfAlbum(name, art) { return lfTags(await jget('https://ws.audioscrobbler.com/2.0/?method=album.gettoptags&autocorrect=0&format=json&api_key=' + LASTFM + '&artist=' + encodeURIComponent(art) + '&album=' + encodeURIComponent(name))); },
  async mbArtist(name) {
    const j = await jget('https://musicbrainz.org/ws/2/artist/?fmt=json&limit=3&query=' + encodeURIComponent('artist:"' + luc(name) + '"'));
    const k = norm(name), a = (j.artists || []).find(x => norm(x.name) === k && (x.score || 0) >= 90);
    return a ? topTags(a) : [];
  },
  async mbAlbum(name, art) {
    const j = await jget('https://musicbrainz.org/ws/2/release-group/?fmt=json&limit=3&query=' + encodeURIComponent('releasegroup:"' + luc(name) + '" AND artist:"' + luc(art) + '"'));
    const k = norm(name), a = (j['release-groups'] || []).find(x => norm(x.title) === k && (x.score || 0) >= 90);
    return a ? topTags(a) : [];
  },
  async itArtist(name) {
    const j = await jget('https://itunes.apple.com/search?media=music&entity=musicArtist&limit=5&term=' + encodeURIComponent(name));
    const k = norm(name), a = (j.results || []).find(x => norm(x.artistName) === k && x.primaryGenreName);
    return a ? [String(a.primaryGenreName).toLowerCase()] : [];
  },
  async dzAlbum(name, art) {
    const j = await jget('https://api.deezer.com/search/album?limit=5&q=' + encodeURIComponent('artist:"' + luc(art) + '" album:"' + luc(name) + '"'));
    const k = norm(name), ka = norm(art), a = (j.data || []).find(x => norm(x.title) === k && norm((x.artist || {}).name) === ka);
    if (!a) return [];
    const d = await jget('https://api.deezer.com/album/' + a.id);
    return ((d.genres || {}).data || []).map(x => String(x.name).toLowerCase()).slice(0, 3);
  }
};
const GAP = { sp: 150, lf: 300, mb: 1100, it: 1500, dz: 400 };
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
  const errs = {}, ok = {}, fails = {}, dead = {};
  /* ask one source; undefined = it failed or is skipped, an array (maybe empty) = it answered */
  const ask = async (src, f) => {
    if (dead[src]) return undefined;
    try { const g = await f(); fails[src] = 0; ok[src] = (ok[src] || 0) + 1; await sleep(GAP[src.slice(0, 2)] || 500); return g; }
    catch (e) { const m = src + ' ' + e.message; errs[m] = (errs[m] || 0) + 1; await sleep(1000); if ((fails[src] = (fails[src] || 0) + 1) >= 3) dead[src] = true; return undefined; }
  };
  let aDone = 0, aFound = 0, bDone = 0, bFound = 0, spTried = 0, spHit = 0; const ng = {}, nb = {};
  const save = async (id, o) => { await db.set(`${base}/musicboxMeta/${id}`, { m: o }, true); };
  for (const [k, name, id] of aTodo) {
    if (used() > budget * 0.6) break;
    let g = [], answered = false;
    if (id && (spTried < 12 || spHit > 0)) { const r = await ask('spotify', async () => (await sp(tok, 'https://api.spotify.com/v1/artists/' + id, {})).genres || []); if (r) { spTried++; if (r.length) { spHit++; g = r; } } }
    const chain = [LASTFM && ['lastfm', () => SRC.lfArtist(name)], ['musicbrainz', () => SRC.mbArtist(name)], ['apple', () => SRC.itArtist(name)]].filter(Boolean);
    for (const [src, f] of chain) { if (g.length) break; const r = await ask(src, f); if (r === undefined) continue; answered = true; if (r.length) g = r; }
    if (g.length) { ng[k] = g.slice(0, 3); aDone++; aFound++; }
    else if (answered) { ng[k] = ['none']; aDone++; }
    else if (chain.every(([src]) => dead[src])) break;
    if (aDone && aDone % 25 === 0) await save('genres', ng);
  }
  if (aDone) await save('genres', ng);
  for (const [k, name, art] of bTodo) {
    if (used() > budget) break;
    let g = [], answered = false;
    const chain = [LASTFM && ['lastfm', () => SRC.lfAlbum(name, art)], ['musicbrainz', () => SRC.mbAlbum(name, art)], ['deezer', () => SRC.dzAlbum(name, art)]].filter(Boolean);
    for (const [src, f] of chain) { if (g.length) break; const r = await ask(src, f); if (r === undefined) continue; answered = true; if (r.length) g = r; }
    if (g.length) { nb[k] = g.slice(0, 3); bDone++; bFound++; }
    else if (answered) { nb[k] = ['none']; bDone++; }
    else if (chain.every(([src]) => dead[src])) break;
    if (bDone && bDone % 25 === 0) await save('albumGenres', nb);
  }
  if (bDone) await save('albumGenres', nb);
  const aLeft = aTodo.length - aDone, bLeft = bTodo.length - bDone;
  await db.set(`${base}/musicboxMeta/genreJob`, { at: Date.now(), artists: aDone, artistsFound: aFound, artistsLeft: aLeft, albums: bDone, albumsFound: bFound, albumsLeft: bLeft });
  console.log(base, 'genre sources answered:', JSON.stringify(ok), 'failed:', JSON.stringify(errs), 'skipped for this run:', Object.keys(dead).join(',') || 'none', 'time used', Math.round(used() / 1000) + 's');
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
