/* ═══ ONE PARTNER SYSTEM FOR EVERY KIND OF BUSINESS (Dec 2026) ═══════════
   Jeffery, 4-5 Dec: car washes recruit car drivers and passengers; radio,
   TV, podcasts, digital media and influencers bring passengers with a 10%
   first-ride discount. "One universal partner system for all business
   categories", "Referral attribution survives app installation and
   registration", "No duplicate commissions or promotional discounts",
   "Existing partner referrals remain protected".

   It is the referral_partners table that FTPH/COTRASMOTHA and StarFlex
   already use, with a type, a discount switch, a 12-month window and a
   private dashboard key added. Rules, all agreed in writing:
     - 3% of MsouWout's ACTUAL commission (after any discount) on eligible
       completed, paid, non-test rides, for 12 months.
     - A DRIVER is linked at sign-up (drivers.referral_partner, as before).
     - A PASSENGER is linked by PHONE NUMBER the first time a NEW number
       uses a partner's QR or code. First partner wins, never re-pointed.
       Keyed on the number, so installing the app or signing up later on
       another device keeps the link.
     - 10% off the RIDE FARE (not DASH) of the first completed ride, for a
       partner whose discount is ON. Once per number and once per device. A
       cancelled or refunded ride does not use it up. MsouWout absorbs it:
       the driver earns on the full fare.
   Existing partners (created before this, created_by NULL) keep exactly
   what they had: no time limit, no discount, not editable from the console. */
const crypto = require('crypto');
const pool = require('../db/pool');

const TYPES = ['car_wash', 'radio', 'tv', 'podcast', 'digital_media', 'influencer', 'business'];
const MEDIA = ['radio', 'tv', 'podcast', 'digital_media', 'influencer'];
const TYPE_LABELS = { car_wash: 'Car wash', radio: 'Radyo', tv: 'Televizyon', podcast: 'Podcast',
  digital_media: 'Medya dijital', influencer: 'Enfliyansè', business: 'Lòt biznis' };
const COMMISSION_PCT = 3;          // of MsouWout's commission - the agreed rate, the same for every partner
const ATTRIBUTION_MONTHS = 12;
const MEDIA_DISCOUNT_PCT = 10;

/* The 8 local digits: the same number written +509 3700-1122, 37001122 or
   50937001122 is ONE passenger. */
function phoneKey(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length >= 8 ? d.slice(-8) : '';
}
/* Codes are letters, digits and dashes only, so they survive any QR, link or
   SMS (an old Ajan code with '#' in it could not). */
function cleanCode(c) { return String(c || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 40); }
function codeFromName(name) {
  const base = String(name || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'PATNE';
  return base;
}
function newToken() { return crypto.randomBytes(24).toString('base64url'); }
function isLegacy(p) { return p && !p.created_by; }

async function getPartner(code, client) {
  const c = cleanCode(code);
  if (!c) return null;
  const r = await (client || pool).query(`SELECT * FROM referral_partners WHERE UPPER(code) = $1`, [c]);
  return r.rows[0] || null;
}

/* A phone is NEW when it has never completed a ride and has none in progress. */
async function isNewPassenger(key, client) {
  if (!key) return false;
  const r = await (client || pool).query(
    `SELECT 1 FROM ride_requests
      WHERE RIGHT(regexp_replace(customer_phone, '[^0-9]', '', 'g'), 8) = $1
        AND (status = 'completed' OR status IN ('accepted','in_progress','arrived'))
      LIMIT 1`, [key]);
  return r.rows.length === 0;
}

/* Link a passenger to a partner. Returns { status, partner, link }:
     linked          - new link made now
     already_linked  - this number was already linked (to this or another partner: first wins)
     not_new         - number has already ridden: no link, no discount
     bad_code / inactive */
async function claim(phone, code, opts) {
  const o = opts || {};
  const key = phoneKey(phone);
  if (!key) return { status: 'bad_phone' };
  const p = await getPartner(code, o.client);
  if (!p) return { status: 'bad_code' };
  if (!p.is_active) return { status: 'inactive' };
  /* no self-referral: the partner's own numbers are never its passengers (no discount, no commission) */
  if ([p.contact_phone, p.payout_phone].map(phoneKey).filter(Boolean).includes(key)) return { status: 'own_phone', partner: p };
  const db = o.client || pool;
  const have = await db.query(`SELECT * FROM passenger_referrals WHERE phone = $1`, [key]);
  if (have.rows.length) return { status: 'already_linked', partner: have.rows[0].partner_code === p.code ? p : null, link: have.rows[0] };
  if (!(await isNewPassenger(key, db))) return { status: 'not_new', partner: p };
  const months = p.attribution_months || ATTRIBUTION_MONTHS;
  const ins = await db.query(
    `INSERT INTO passenger_referrals (phone, partner_code, source, device_id, discount_pct, expires_at)
     VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(months => $6))
     ON CONFLICT (phone) DO NOTHING RETURNING *`,
    [key, p.code, String(o.source || 'qr').slice(0, 20), o.device ? String(o.device).slice(0, 64) : null,
     Number(p.discount_pct) || 0, months]);
  if (!ins.rows.length) {
    const again = await db.query(`SELECT * FROM passenger_referrals WHERE phone = $1`, [key]);
    return { status: 'already_linked', partner: null, link: again.rows[0] };
  }
  return { status: 'linked', partner: p, link: ins.rows[0] };
}

/* The passenger's live link (not expired, partner active), or null. */
async function linkFor(phone, client) {
  const key = phoneKey(phone);
  if (!key) return null;
  const r = await (client || pool).query(
    `SELECT pr.*, p.name AS partner_name, p.discount_pct AS partner_discount_pct, p.is_active, p.partner_type,
            p.contact_phone AS partner_contact, p.payout_phone AS partner_payout
       FROM passenger_referrals pr JOIN referral_partners p ON p.code = pr.partner_code
      WHERE pr.phone = $1`, [key]);
  const l = r.rows[0];
  if (!l || !l.is_active) return null;
  if (l.expires_at && new Date(l.expires_at) < new Date()) return null;
  return l;
}

/* Is the first-ride discount still available to this number on this device?
   Read-only - the booking reserves it atomically (reserveDiscount). */
const FREED = `('cancelled','expired','no_driver')`;
async function discountState(phone, device, client) {
  const db = client || pool;
  const l = await linkFor(phone, db);
  if (!l) return { eligible: false, reason: 'no_partner' };
  const pct = Number(l.partner_discount_pct) || 0;
  if (!(pct > 0)) return { eligible: false, reason: 'no_discount', link: l };
  const key = phoneKey(phone);
  if (!(await isNewPassenger(key, db))) return { eligible: false, reason: 'not_first_ride', link: l };
  if (l.discount_ride_id) {
    const r = await db.query(`SELECT status, payment_status FROM ride_requests WHERE id = $1`, [l.discount_ride_id]);
    const st = r.rows[0];
    const freed = !st || ['cancelled', 'expired', 'no_driver'].includes(st.status) || String(st.payment_status || '').toLowerCase() === 'refunded';
    if (!freed) return { eligible: false, reason: 'already_used', link: l };
  }
  if (device) {
    const d = await db.query(`SELECT phone FROM promo_devices WHERE device_id = $1`, [String(device).slice(0, 64)]);
    if (d.rows.length && d.rows[0].phone !== key) return { eligible: false, reason: 'device_used', link: l };
  }
  return { eligible: true, pct, link: l, partner_code: l.partner_code, partner_name: l.partner_name };
}

/* At booking, inside the caller's flow: take the discount for THIS ride, or
   return 0. The UPDATE re-checks that it is still free, so two bookings at the
   same second cannot both get it. */
async function reserveDiscount(phone, device, rideId) {
  const st = await discountState(phone, device);
  if (!st.eligible) return { pct: 0, state: st };
  const key = phoneKey(phone);
  const up = await pool.query(
    `UPDATE passenger_referrals pr SET discount_ride_id = $2
      WHERE pr.phone = $1
        AND (pr.discount_ride_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM ride_requests r WHERE r.id = pr.discount_ride_id
                AND r.status NOT IN ${FREED} AND LOWER(COALESCE(r.payment_status,'')) <> 'refunded'))
      RETURNING pr.partner_code`, [key, rideId]);
  if (!up.rows.length) return { pct: 0, state: { eligible: false, reason: 'already_used' } };
  if (device) {
    await pool.query(
      `INSERT INTO promo_devices (device_id, phone, ride_id) VALUES ($1, $2, $3)
       ON CONFLICT (device_id) DO UPDATE SET ride_id = EXCLUDED.ride_id WHERE promo_devices.phone = EXCLUDED.phone`,
      [String(device).slice(0, 64), key, rideId]);
  }
  return { pct: st.pct, partner_code: up.rows[0].partner_code, state: st };
}

module.exports = { TYPES, MEDIA, TYPE_LABELS, COMMISSION_PCT, ATTRIBUTION_MONTHS, MEDIA_DISCOUNT_PCT,
  phoneKey, cleanCode, codeFromName, newToken, isLegacy, getPartner, isNewPassenger, claim, linkFor,
  discountState, reserveDiscount };
