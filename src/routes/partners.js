/* ═══ PARTNERS: public QR/code, private dashboard, console, report (Dec 2026) ═══
   See services/partners.js for the rules. Three audiences, three doors:
     PUBLIC     GET  /public/:code         the QR landing page: name + discount, never the commission
                POST /claim                link a NEW passenger number to a partner
                GET  /discount             "is my 10% still there?" for the booking page
     PARTNER    GET  /dashboard/:token     its OWN numbers, by the secret key in its private link
     CONSOLE    /internal/console/*        Jennifer, server to server (INTERNAL_SERVICE_KEY + her name)
   The commission rate is in no public answer. */
const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const pool = require('../db/pool');
const svc = require('../services/partners');
const pricing = require('../services/pricing');

const SITE = 'https://msouwout.com';
const linkFor = (code) => SITE + '/p/?c=' + encodeURIComponent(code);
const dashLink = (token) => SITE + '/patne.html?t=' + encodeURIComponent(token);

/* ── PUBLIC ─────────────────────────────────────────────────────────────── */
router.get('/public/:code', async (req, res) => {
  try {
    const p = await svc.getPartner(req.params.code);
    if (!p || !p.is_active) return res.status(404).json({ error: 'not_found' });
    res.json({ code: p.code, name: p.name, type: p.partner_type,
               discount_pct: Number(p.discount_pct) || 0 });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* A tiny per-IP brake so the claim door cannot be used to probe which numbers
   have ridden. 30 a minute is far above any real use. */
const hits = new Map();
function brake(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const now = Date.now(), h = hits.get(ip) || [];
  const recent = h.filter(t => now - t < 60000); recent.push(now); hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 30;
}

router.post('/claim', async (req, res) => {
  try {
    if (brake(req)) return res.status(429).json({ error: 'slow_down' });
    const b = req.body || {};
    const out = await svc.claim(b.phone, b.code, { source: b.source === 'code' ? 'code' : 'qr', device: b.device_id });
    if (out.status === 'bad_phone') return res.status(400).json({ error: 'bad_phone' });
    if (out.status === 'bad_code' || out.status === 'inactive') return res.status(404).json({ error: 'bad_code' });
    const d = await svc.discountState(b.phone, b.device_id);
    /* Says only what the passenger needs: is there a discount for me. */
    res.json({ status: out.status, partner_name: out.partner ? out.partner.name : null,
               discount_pct: d.eligible ? d.pct : 0 });
  } catch (e) { console.error('partner claim', e.message); res.status(500).json({ error: 'server' }); }
});

router.get('/discount', async (req, res) => {
  try {
    if (brake(req)) return res.status(429).json({ error: 'slow_down' });
    const phone = String(req.query.phone || ''), device = String(req.query.device_id || '');
    if (req.query.code) {
      /* typed in the booking: check the code exists and whether THIS number could still use it */
      const p = await svc.getPartner(req.query.code);
      if (!p || !p.is_active) return res.json({ eligible: false, reason: 'bad_code' });
      const link = await svc.linkFor(phone);
      if (link && link.partner_code !== p.code) return res.json({ eligible: false, reason: 'other_partner' });
      if (!link) {
        if (!(await svc.isNewPassenger(svc.phoneKey(phone)))) return res.json({ eligible: false, reason: 'not_first_ride', partner_name: p.name });
        const pct = Number(p.discount_pct) || 0;
        return res.json({ eligible: pct > 0, pct, partner_name: p.name, reason: pct > 0 ? null : 'no_discount' });
      }
    }
    const d = await svc.discountState(phone, device);
    res.json({ eligible: !!d.eligible, pct: d.eligible ? d.pct : 0, partner_name: d.partner_name || (d.link && d.link.partner_name) || null, reason: d.reason || null });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* ── NUMBERS (shared by the dashboard, the console and the report) ─────── */
const ELIG = `r.status = 'completed' AND LOWER(COALESCE(r.payment_status,'')) = 'paid' AND COALESCE(r.is_test,false) = false`;

async function partnerNumbers(code, from, to) {
  const params = [code];
  let period = '';
  if (from) { params.push(from); period += ` AND r.completed_at >= $${params.length}`; }
  if (to) { params.push(to); period += ` AND r.completed_at < $${params.length}`; }
  const drivers = await pool.query(`SELECT COUNT(*)::int AS n FROM drivers WHERE referral_partner = $1`, [code]);
  const pax = await pool.query(`SELECT COUNT(*)::int AS n FROM passenger_referrals WHERE partner_code = $1`, [code]);
  const rides = await pool.query(
    `SELECT COUNT(*)::int AS rides,
            COUNT(*) FILTER (WHERE r.discount_partner = $1 AND r.discount_amount > 0)::int AS first_rides,
            COALESCE(SUM(r.discount_amount) FILTER (WHERE r.discount_partner = $1), 0)::int AS discounts
       FROM ride_requests r LEFT JOIN drivers d ON d.id = r.driver_id
      WHERE ${ELIG} AND (r.passenger_partner = $1 OR d.referral_partner = $1) ${period}`, params);
  const com = await pool.query(
    `SELECT COALESCE(SUM(COALESCE(e.amount_exact, e.amount)) FILTER (WHERE e.status = 'pending'), 0)::float AS owed,
            COALESCE(SUM(COALESCE(e.amount_exact, e.amount)) FILTER (WHERE e.status = 'paid'), 0)::float AS paid,
            COALESCE(SUM(COALESCE(e.amount_exact, e.amount)), 0)::float AS total
       FROM ride_earnings e JOIN ride_requests r ON r.id = e.ride_id
      WHERE e.recipient_type IN ('referral','referral_passenger') AND e.recipient_id = $1 ${period}`, params);
  const payouts = await pool.query(
    `SELECT reference, amount, status, created_at, paid_at FROM driver_payouts
      WHERE recipient_type = 'referral' AND recipient_id = $1 ORDER BY created_at DESC LIMIT 20`, [code]);
  const r2 = (x) => Math.round(Number(x || 0) * 100) / 100;
  return { drivers: drivers.rows[0].n, passengers: pax.rows[0].n, rides: rides.rows[0].rides,
           first_rides: rides.rows[0].first_rides, discounts: rides.rows[0].discounts,
           commission_owed: r2(com.rows[0].owed), commission_paid: r2(com.rows[0].paid), commission_total: r2(com.rows[0].total),
           payouts: payouts.rows };
}

/* What MsouWout KEEPS (Jeffery, 5 Dec: "how much revenue MsouWout retains after the discount, partner
   commissions, and payment processing fees"). One line per ride, summed. `where` narrows the rides. */
async function sustainability(from, to, partnerCode) {
  const cfg = await pricing.getPricingConfig();
  const fee = { moncash: Number(cfg.gateway_fee_pct_moncash) || 0, natcash: Number(cfg.gateway_fee_pct_natcash) || 0 };
  const params = []; let where = ELIG;
  if (from) { params.push(from); where += ` AND r.completed_at >= $${params.length}`; }
  if (to) { params.push(to); where += ` AND r.completed_at < $${params.length}`; }
  if (partnerCode) { params.push(partnerCode); where += ` AND (r.passenger_partner = $${params.length} OR d.referral_partner = $${params.length})`; }
  const q = await pool.query(
    `SELECT r.id, r.price, r.discount_amount, r.platform_fee, r.msouwout_medical_fee, r.total_with_protection,
            LOWER(COALESCE(r.payment_method, '')) AS method,
            (SELECT COALESCE(SUM(COALESCE(e.amount_exact, e.amount)), 0) FROM ride_earnings e
              WHERE e.ride_id = r.id AND e.recipient_type IN ('referral','referral_passenger')) AS partner_com
       FROM ride_requests r LEFT JOIN drivers d ON d.id = r.driver_id
      WHERE ${where}`, params);
  const t = { rides: 0, fares: 0, discounts: 0, commission_before: 0, commission_after: 0, dash_share: 0,
              partner_commissions: 0, processing_fees: 0, collected: 0 };
  for (const r of q.rows) {
    const disc = Number(r.discount_amount) || 0, pf = Number(r.platform_fee) || 0, coll = Number(r.total_with_protection) || 0;
    t.rides++; t.fares += Number(r.price) || 0; t.discounts += disc;
    t.commission_before += pf + disc; t.commission_after += pf; t.dash_share += Number(r.msouwout_medical_fee) || 0;
    t.partner_commissions += Number(r.partner_com) || 0; t.collected += coll;
    t.processing_fees += coll * (fee[r.method] || 0);
  }
  const r2 = (x) => Math.round(x * 100) / 100;
  t.kept = r2(t.commission_after + t.dash_share - t.partner_commissions - t.processing_fees);
  t.kept_per_ride = t.rides ? r2(t.kept / t.rides) : 0;
  Object.keys(t).forEach(k => { t[k] = r2(t[k]); });
  t.fee_rates = fee;
  return t;
}

/* ── PARTNER'S PRIVATE DASHBOARD ──────────────────────────────────────── */
router.get('/dashboard/:token', async (req, res) => {
  try {
    if (brake(req)) return res.status(429).json({ error: 'slow_down' });
    const tok = String(req.params.token || '');
    if (tok.length < 20) return res.status(404).json({ error: 'not_found' });
    const r = await pool.query(`SELECT * FROM referral_partners WHERE dashboard_token = $1`, [tok]);
    const p = r.rows[0];
    if (!p) return res.status(404).json({ error: 'not_found' });
    const n = await partnerNumbers(p.code);
    res.json({ name: p.name, code: p.code, type: p.partner_type, active: p.is_active,
               discount_on: Number(p.discount_pct) > 0, discount_pct: Number(p.discount_pct) || 0,
               link: linkFor(p.code), since: p.created_at, numbers: n });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* ── JENNIFER'S CONSOLE ───────────────────────────────────────────────── */
function internalKey(req, res, next) {
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(503).json({ error: 'link_not_configured' });
  const a = Buffer.from(String(req.get('x-internal-key') || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}
const by = (req) => String((req.body && req.body.by) || '').trim().slice(0, 60);
function view(p, n) {
  return { code: p.code, name: p.name, type: p.partner_type, type_label: svc.TYPE_LABELS[p.partner_type] || p.partner_type,
    active: p.is_active, discount_pct: Number(p.discount_pct) || 0, commission_pct: Number(p.commission_pct) || 0,
    attribution_months: p.attribution_months, legacy: svc.isLegacy(p),
    contact_name: p.contact_name, contact_phone: p.contact_phone, payout_phone: p.payout_phone, notes: p.notes,
    created_at: p.created_at, created_by: p.created_by,
    link: linkFor(p.code), dashboard: p.dashboard_token ? dashLink(p.dashboard_token) : null, numbers: n || null };
}

router.get('/internal/console', internalKey, async (req, res) => {
  try {
    const r = await pool.query(`SELECT * FROM referral_partners ORDER BY (created_by IS NULL), created_at DESC`);
    const out = [];
    for (const p of r.rows) out.push(view(p, await partnerNumbers(p.code)));
    res.json({ partners: out, types: svc.TYPES, type_labels: svc.TYPE_LABELS,
               rules: { commission_pct: svc.COMMISSION_PCT, months: svc.ATTRIBUTION_MONTHS, media_discount_pct: svc.MEDIA_DISCOUNT_PCT, media_types: svc.MEDIA } });
  } catch (e) { console.error('partners console', e.message); res.status(500).json({ error: 'server' }); }
});

router.post('/internal/console', internalKey, async (req, res) => {
  try {
    const who = by(req); const b = req.body || {};
    if (!who) return res.status(400).json({ error: 'name_required' });
    const name = String(b.name || '').trim().slice(0, 120);
    const type = svc.TYPES.includes(b.type) ? b.type : null;
    if (!name || !type) return res.status(400).json({ error: 'name_and_type_required' });
    const digits = (p) => String(p || '').replace(/\D/g, '');
    const norm = (p) => { const d = digits(p); return d.length === 8 ? '+509' + d : (d.length === 11 && d.startsWith('509') ? '+' + d : (d ? null : '')); };
    const contact = norm(b.contact_phone), payout = norm(b.payout_phone);
    if (contact === null || payout === null) return res.status(400).json({ error: 'bad_phone' });
    /* the code: asked for, or made from the name; letters/digits/dashes, unique */
    let code = svc.cleanCode(b.code) || svc.codeFromName(name);
    if (code.length < 3) return res.status(400).json({ error: 'bad_code' });
    for (let i = 0; i < 50; i++) {
      const c = i ? code.slice(0, 36) + '-' + (i + 1) : code;
      const ex = await pool.query(`SELECT 1 FROM referral_partners WHERE UPPER(code) = $1`, [c]);
      if (!ex.rows.length) { code = c; break; }
      if (b.code && i === 0) return res.status(409).json({ error: 'code_taken' });
    }
    /* "Keep the 10% first-ride discount ON for media outlets and influencers, and OFF by default for
       car washes and other business partners." */
    const discount = svc.MEDIA.includes(type) ? svc.MEDIA_DISCOUNT_PCT : 0;
    const ins = await pool.query(
      `INSERT INTO referral_partners (code, name, contact_name, contact_phone, payout_phone, commission_pct, is_active,
                                      partner_type, discount_pct, attribution_months, dashboard_token, created_by, notes)
       VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8,$9,$10,$11,$12) RETURNING *`,
      [code, name, String(b.contact_name || '').trim().slice(0, 120) || null, contact || null, payout || contact || null,
       svc.COMMISSION_PCT, type, discount, svc.ATTRIBUTION_MONTHS, svc.newToken(), who + ' (konsòl)',
       String(b.notes || '').trim().slice(0, 300) || null]);
    console.log('[PARTNERS] ' + code + ' (' + type + ') created by ' + who);
    res.json({ ok: true, partner: view(ins.rows[0], await partnerNumbers(code)) });
  } catch (e) { console.error('partner create', e.message); res.status(500).json({ error: 'server' }); }
});

/* Change one partner: discount on/off (a special promotion), active, contact. Never the 3% or the 12
   months (the same for everyone), and never a partner that existed before (protected). */
router.post('/internal/console/:code', internalKey, async (req, res) => {
  try {
    const who = by(req); const b = req.body || {};
    if (!who) return res.status(400).json({ error: 'name_required' });
    const p = await svc.getPartner(req.params.code);
    if (!p) return res.status(404).json({ error: 'not_found' });
    if (svc.isLegacy(p)) return res.status(403).json({ error: 'protected_partner' });
    const sets = [], vals = [p.code], changed = {};
    if ('discount_on' in b) { const v = b.discount_on ? svc.MEDIA_DISCOUNT_PCT : 0; if (Number(p.discount_pct) !== v) { vals.push(v); sets.push('discount_pct = $' + vals.length); changed.discount_pct = [Number(p.discount_pct), v]; } }
    if ('active' in b) { const v = !!b.active; if (p.is_active !== v) { vals.push(v); sets.push('is_active = $' + vals.length); changed.is_active = [p.is_active, v]; } }
    for (const k of ['contact_name', 'notes']) if (k in b) { const v = String(b[k] || '').trim().slice(0, k === 'notes' ? 300 : 120) || null; if ((p[k] || null) !== v) { vals.push(v); sets.push(k + ' = $' + vals.length); changed[k] = [p[k], v]; } }
    for (const k of ['contact_phone', 'payout_phone']) if (k in b) {
      const d = String(b[k] || '').replace(/\D/g, ''); const v = d.length === 8 ? '+509' + d : (d.length === 11 && d.startsWith('509') ? '+' + d : (d ? undefined : null));
      if (v === undefined) return res.status(400).json({ error: 'bad_phone' });
      if ((p[k] || null) !== v) { vals.push(v); sets.push(k + ' = $' + vals.length); changed[k] = [p[k], v]; }
    }
    if (!sets.length) return res.json({ ok: true, changed: {} });
    await pool.query(`UPDATE referral_partners SET ${sets.join(', ')}, updated_at = NOW() WHERE code = $1`, vals);
    /* recorded like every other money setting: who, when, old, new - one row per field */
    for (const [k, v] of Object.entries(changed)) {
      await pool.query(`INSERT INTO pricing_changes (field, old_value, new_value, changed_by, source) VALUES ($1,$2,$3,$4,'partner')`,
        [('partner:' + p.code + ':' + k).slice(0, 60), v[0] == null ? null : String(v[0]).slice(0, 40), String(v[1] == null ? '' : v[1]).slice(0, 40), who + ' (konsòl)']);
    }
    console.log('[PARTNERS] ' + p.code + ' changed by ' + who + ': ' + Object.keys(changed).join(','));
    const fresh = await svc.getPartner(p.code);
    res.json({ ok: true, changed, partner: view(fresh, await partnerNumbers(p.code)) });
  } catch (e) { console.error('partner update', e.message); res.status(500).json({ error: 'server' }); }
});

/* One partner, in detail: its drivers and passengers (phones masked to the last 4), recent rides. */
router.get('/internal/console/:code/detail', internalKey, async (req, res) => {
  try {
    const p = await svc.getPartner(req.params.code);
    if (!p) return res.status(404).json({ error: 'not_found' });
    const mask = (ph) => { const d = String(ph || '').replace(/\D/g, ''); return d.length >= 4 ? '••••' + d.slice(-4) : ''; };
    const drv = await pool.query(`SELECT full_name, phone, vehicle_type, status, created_at FROM drivers WHERE referral_partner = $1 ORDER BY created_at DESC LIMIT 200`, [p.code]);
    const pax = await pool.query(`SELECT phone, source, created_at, expires_at, discount_ride_id FROM passenger_referrals WHERE partner_code = $1 ORDER BY created_at DESC LIMIT 200`, [p.code]);
    res.json({ partner: view(p, await partnerNumbers(p.code)),
      drivers: drv.rows.map(d => ({ name: d.full_name, phone: mask(d.phone), vehicle: d.vehicle_type, status: d.status, at: d.created_at })),
      passengers: pax.rows.map(x => ({ phone: mask(x.phone), source: x.source, at: x.created_at, until: x.expires_at, used_discount: !!x.discount_ride_id })),
      sustainability: await sustainability(null, null, p.code) });
  } catch (e) { res.status(500).json({ error: 'server' }); }
});

/* The sustainability report: overall + per partner, for a period. Discounts (promotional expense) and
   commissions are separate lines, as Jeffery asked. */
router.get('/internal/console-report', internalKey, async (req, res) => {
  try {
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? req.query.from : null;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? req.query.to : null;
    const overall = await sustainability(from, to, null);
    const ps = await pool.query(`SELECT code, name, partner_type FROM referral_partners ORDER BY name`);
    const per = [];
    for (const p of ps.rows) {
      const s = await sustainability(from, to, p.code);
      if (s.rides || s.partner_commissions) per.push({ code: p.code, name: p.name, type: p.partner_type, ...s });
    }
    res.json({ from, to, overall, partners: per });
  } catch (e) { console.error('report', e.message); res.status(500).json({ error: 'server' }); }
});

module.exports = router;
module.exports.sustainability = sustainability;
