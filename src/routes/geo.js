/* 19 Dec 2026 (Jeffery/Jennifer: same trip, phone 9.8 km / tablet 5.9 km).
 * ONE answer per address text, for every device.
 *
 * The fare is distance between two points, so two devices only agree if they hold the SAME points. A typed address
 * used to be looked up by each phone directly at two free map services (Nominatim, then Photon when Nominatim
 * refused) - a phone whose network was rate-limited got Photon's answer, another got Nominatim's, and Photon also
 * returns the CENTRE of a commune boundary (Pétion-Ville's is up in the hills, 15 km from Clercine instead of 10).
 *
 * Now the page asks HERE: the first lookup of a text is made by the server (Nominatim, then Photon, never a
 * boundary centre when a real place exists, Haiti only) and stored; every later lookup of the same text - from any
 * device - gets the stored point. GET /api/geo/point?q=... -> { lat, lng, label, source, cached }
 */
const express = require('express');
const router = express.Router();
const pool = require('../db/pool');

const UA = { 'User-Agent': 'MsouWout/1.0 (msouwout.com; fare geocoding)', 'Accept-Language': 'ht,fr,en' };
const NOMINATIM = process.env.GEO_NOMINATIM_URL || 'https://nominatim.openstreetmap.org';
const PHOTON = process.env.GEO_PHOTON_URL || 'https://photon.komoot.io';
const TTL_DAYS = 60;
const inHaiti = (lat, lng) => lat >= 17.9 && lat <= 20.2 && lng >= -74.6 && lng <= -71.5;
const BOUNDARY = /^(administrative|political|boundary)$/i;

function norm(q) {
  return String(q || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9#]+/g, ' ').trim().slice(0, 160);
}
/* the free services allow ~1 request per second: one queue for the whole server */
let chain = Promise.resolve(); let last = 0;
function paced(fn) {
  const run = chain.then(async () => {
    const wait = Math.max(0, last + 1100 - Date.now()); if (wait) await new Promise((r) => setTimeout(r, wait));
    last = Date.now(); return fn();
  });
  chain = run.catch(() => {}); return run;
}
async function getJson(url) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
  try { const r = await fetch(url, { headers: UA, signal: ac.signal }); if (!r.ok) throw new Error('upstream ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
function pick(list) {          /* a real place first; a boundary centre only when nothing else matched */
  const ok = list.filter((x) => inHaiti(x.lat, x.lng));
  return ok.find((x) => !x.boundary) || ok[0] || null;
}
async function lookup(q) {
  try {
    const n = await paced(() => getJson(NOMINATIM + '/search?format=json&limit=5&countrycodes=ht&q=' + encodeURIComponent(q)));
    const hit = pick((n || []).map((x) => ({ lat: +x.lat, lng: +x.lon, label: String(x.display_name || '').split(',').slice(0, 3).join(','),
      boundary: x.class === 'boundary' || BOUNDARY.test(x.type || '') })));
    if (hit) return Object.assign(hit, { source: 'nominatim' });
  } catch (e) { /* try the second service */ }
  try {
    const p = await paced(() => getJson(PHOTON + '/api/?limit=5&lat=18.54&lon=-72.34&q=' + encodeURIComponent(q)));
    const hit = pick(((p && p.features) || []).filter((f) => !(f.properties || {}).countrycode || f.properties.countrycode === 'HT')
      .map((f) => ({ lat: +f.geometry.coordinates[1], lng: +f.geometry.coordinates[0],
        label: [f.properties.name, f.properties.district, f.properties.city].filter(Boolean).join(', '),
        boundary: BOUNDARY.test(f.properties.osm_value || '') || f.properties.osm_key === 'boundary' })));
    if (hit) return Object.assign(hit, { source: 'photon' });
  } catch (e) { /* nothing found */ }
  return null;
}

router.get('/point', async (req, res) => {
  const raw = String(req.query.q || '').slice(0, 200); const key = norm(raw);
  if (key.length < 3) return res.status(400).json({ error: 'query_too_short' });
  try {
    const c = await pool.query(`SELECT lat, lng, label, source FROM geo_points WHERE q_norm = $1 AND created_at > NOW() - INTERVAL '${TTL_DAYS} days'`, [key]);
    if (c.rows.length) {
      pool.query('UPDATE geo_points SET hits = hits + 1 WHERE q_norm = $1', [key]).catch(() => {});
      const r = c.rows[0]; res.set('Cache-Control', 'public, max-age=3600');
      return res.json({ lat: +r.lat, lng: +r.lng, label: r.label, source: r.source, cached: true });
    }
    const hit = await lookup(raw);
    if (!hit) return res.status(404).json({ error: 'not_found' });
    await pool.query(`INSERT INTO geo_points (q_norm, lat, lng, label, source) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (q_norm) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, label = EXCLUDED.label, source = EXCLUDED.source, created_at = NOW()`,
      [key, hit.lat, hit.lng, String(hit.label || '').slice(0, 200), hit.source]);
    res.json({ lat: hit.lat, lng: hit.lng, label: hit.label, source: hit.source, cached: false });
  } catch (e) { console.error('geo point error:', e.message); res.status(500).json({ error: 'server' }); }
});

module.exports = router;
module.exports._norm = norm;
