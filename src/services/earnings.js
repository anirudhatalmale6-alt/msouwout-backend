/* ===========================================================================
   WHO IS OWED WHAT, FOR EVERY RIDE.

   Jeffery's priority, asked for four times: "Complete the earnings records for
   drivers, DASH and referral agents, reusing existing calculations. No live
   payouts until we approve the daily settlement process."

   The gap this closes, from the audit on 24 Sep: the money was already being
   worked out correctly on every ride and stored as COLUMNS ON THE RIDE, then
   added up with SUM() whenever a screen asked. Nothing anywhere said "this
   driver is owed this much for this ride, and it has not been paid." That
   sentence is what a payout run reads, what an argument with a driver is
   settled by, and what stops the same ride being paid twice.

   Three rules this file exists to keep:

   1. IT INVENTS NOTHING. Every amount is copied from a column the pricing
      service already wrote when the ride was created. If a number is wrong
      here it was wrong on the ride, and fixing it here would hide that.

   2. A RIDE EARNS ONCE. (ride_id, recipient_type) is UNIQUE, and every write
      is ON CONFLICT DO NOTHING. Calling this twice for the same ride - a retry,
      a double tap, a backfill running over rides already recorded - cannot
      create a second entitlement. In money code, idempotency is not an
      optimisation; it is the whole design.

   3. IT MOVES NO MONEY. Nothing here talks to a payment gateway. It writes
      rows with status 'pending' and stops. Approving and sending is a separate
      step that Jeffery has said must wait for his authorisation.
   =========================================================================== */

const pricing = require('./pricing');
const pool = require('../db/pool');

/* Only a ride that is finished AND actually paid for creates an entitlement.
   A completed ride nobody paid for owes the driver nothing yet - and recording
   it as owed would put a debt on the platform for money it never received. */
/* 🚨 26 Sep - ALIAS-QUALIFIED, and it has to stay that way. This was written
   unqualified, and it is only ever used against RIDE_SELECT, which LEFT JOINs
   drivers - and drivers has a status column of its own. Postgres answered
   every call with `column reference "status" is ambiguous`, so recordForRide
   and backfill BOTH threw, silently: the boot backfill logs and moves on by
   design, and recordForRide is fired with .catch() on purpose so a ledger
   problem cannot fail a ride.

   The result was a ledger that had never recorded a single row in production
   while every test passed - because the stand-in database in the tests is not
   Postgres and has no opinion about ambiguity. What caught it was reading the
   service's own boot log after deploying, not the test suite. */
/* 🚨 `NOT r.is_test` IS THE FIRST OF THE THREE PLACES A TEST RIDE IS KEPT
   OUT OF MONEY. This one is the most important: no ledger row means no
   entitlement, which means a test ride can never reach a driver payout or a
   driver's earnings statement. Everything downstream reads ride_earnings, so
   excluding it here excludes it from all of that at once.
   ⛔ COALESCE, so a row written before the column existed counts as real -
   the safe direction. See the note on is_test in db/init.js. */
const ELIGIBLE = "r.status = 'completed' AND LOWER(COALESCE(r.payment_status,'')) = 'paid'"
               + " AND COALESCE(r.is_test,false) = false";

/* What each party is owed on one ride, taken from the ride's own columns.
   The arithmetic mirrors the response /complete has always returned, so the
   ledger and the driver's screen cannot disagree. */
function splitFor(ride) {
  const driverGross = Number(ride.driver_earning) || 0;
  const driverDash = Number(ride.driver_dash_share) || 0;

  /* ═══ THE SHARED-MOTO EXTRA PASSENGERS ═══════════════════════════════════
     Agreed 8 Oct: 50 from the extra passenger → 13 DASH, 27 driver, 10
     MsouWout.

     🔑 ONE MOVEMENT, NOT THREE. The 50 is already inside `price`, so the
     ordinary 20% commission has already given MsouWout exactly 10 and left 40
     with the driver. All that remains is to move 13 of the driver's 40 to
     DASH, which lands on 27/13/10 without touching the commission rate at all
     - Jeffery: "Do not change the current commission structure."

     ⛔ Only passengers whose coverage is ACTIVE count. A registered but
     unpaid extra passenger is not covered, so DASH is not owed for them. */
  /* Taken from the rows themselves, which hold the figure agreed at booking.
     Falls back to counting heads at today's moto rate only when the caller
     did not supply it, so an older call site cannot silently produce zero. */
  const extraDash = (ride.extra_dash != null)
    ? Number(ride.extra_dash) || 0
    : (Number(ride.extra_pax) || 0) *
      pricing.calculateExtraPassenger(null, 'moto').dash_fee;

  const rows = [
    { type: 'driver',
      /* 80% of the fare, less his own DASH half, less 13 for each covered
         extra passenger he took on. */
      amount: Math.round(driverGross - driverDash - extraDash),
      recipient_id: ride.driver_id || null,
      phone: ride.driver_payout_phone || ride.driver_phone || null },
    { type: 'dash',
      amount: Math.round((Number(ride.dash_fee) || 0) + extraDash),
      recipient_id: null, phone: null },
    { type: 'msouwout',
      amount: Math.round((Number(ride.platform_fee) || 0) +
                         (Number(ride.msouwout_medical_fee) || 0)),
      recipient_id: null, phone: null }
  ];

  /* ⚠️ THE REFERRAL AGENT'S SHARE IS THE ONE NUMBER NOT ALREADY DECIDED.
     Every partner in the table is currently set to 0%, so nothing non-zero can
     be written today - which is the safe state to ship in.
     The base used here is MsouWout's own fee, because an agent commission
     normally comes out of the platform's cut rather than the driver's pocket.
     That is a business decision, not a technical one, so it is written down
     loudly and confirmed with Jeffery BEFORE any partner is given a rate. */
  /* Dec 2026 (Jeffery): the partner's 3% is of MsouWout's ACTUAL commission
     - platform_fee is already AFTER any first-ride discount - and is kept to
     the cent (amount_exact); `amount` stays the rounded gourde the older
     screens read. Two partners can earn on one ride: the driver's (who
     recruited him) and the passenger's (whose QR/code she used). */
  const key = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 8 ? d.slice(-8) : ''; };
  const selfRide = !!key(ride.customer_phone) && key(ride.customer_phone) === key(ride.driver_phone);
  const base = (Number(ride.platform_fee) || 0);
  const pct = Number(ride.referral_pct) || 0;
  /* A new-style partner (attribution_months set) earns for that long after
     the driver signed up; the original partners keep no limit, as agreed. */
  const inWindow = !ride.referral_months || !ride.completed_at ||
    new Date(ride.completed_at) <= new Date(new Date(ride.referral_since || ride.driver_created_at || ride.completed_at).getTime() + ride.referral_months * 30.4375 * 86400000);
  if (pct > 0 && ride.referral_partner && inWindow && !selfRide) {
    const exact = Math.round(base * pct) / 100;
    rows.push({ type: 'referral', amount: Math.round(exact), exact,
                recipient_id: ride.referral_partner,
                phone: ride.referral_payout || ride.referral_phone || null });
  }
  const ppct = Number(ride.pax_pct) || 0;
  const partnerOwnPhone = [ride.pax_contact, ride.pax_payout].map(key).filter(Boolean).includes(key(ride.customer_phone));
  if (ppct > 0 && ride.passenger_partner && !selfRide && !partnerOwnPhone) {
    const exact = Math.round(base * ppct) / 100;
    rows.push({ type: 'referral_passenger', amount: Math.round(exact), exact,
                recipient_id: ride.passenger_partner,
                phone: ride.pax_payout || ride.pax_contact || null });
  }
  return rows.filter(r => r.amount > 0 || (r.exact || 0) > 0);
}

const RIDE_SELECT = `
  SELECT r.id, r.tracking_code, r.driver_id, r.completed_at,
         r.driver_earning, r.driver_dash_share, r.dash_fee,
         r.platform_fee, r.msouwout_medical_fee,
         /* How many extra passengers on this ride are actually COVERED.
            Counted here rather than joined in splitFor, because splitFor is a
            pure function and has to stay one - it is called from the ride
            response as well as from the ledger, and the two must not be able
            to disagree. ⛔ coverage_active, not just the row existing: an
            unpaid extra passenger earns DASH nothing. */
         /* 🔑 SUM WHAT WAS AGREED, do not recompute it. Each row stores the
            dash_fee that applied when the passenger was registered, so a
            later change to the rate - or a different rate for cars than for
            motos - can never silently rewrite what an old ride owed. */
         (SELECT COALESCE(SUM(x.dash_fee),0) FROM ride_extra_passengers x
           WHERE x.ride_id = r.id AND x.coverage_active = true)::int AS extra_dash,
         (SELECT COUNT(*) FROM ride_extra_passengers x
           WHERE x.ride_id = r.id AND x.coverage_active = true)::int AS extra_pax,
         d.phone AS driver_phone, d.referral_partner,
         p.commission_pct AS referral_pct, p.contact_phone AS referral_phone,
         p.payout_phone AS referral_payout, p.attribution_months AS referral_months,
         d.referral_partner_at AS referral_since, d.created_at AS driver_created_at,
         r.customer_phone, r.passenger_partner, r.discount_amount,
         pp.commission_pct AS pax_pct, pp.contact_phone AS pax_contact, pp.payout_phone AS pax_payout
    FROM ride_requests r
    LEFT JOIN drivers d ON r.driver_id = d.id
    LEFT JOIN referral_partners p
           ON p.code = d.referral_partner AND p.is_active = true
    LEFT JOIN referral_partners pp
           ON pp.code = r.passenger_partner AND pp.is_active = true
`;

/* Record the entitlements for ONE ride. Safe to call as often as you like. */
async function recordForRide(rideId) {
  const q = await pool.query(`${RIDE_SELECT} WHERE r.id = $1 AND ${ELIGIBLE}`, [rideId]);
  if (!q.rows.length) return { recorded: 0, reason: 'not completed and paid' };
  const ride = q.rows[0];
  let recorded = 0;
  for (const row of splitFor(ride)) {
    const ins = await pool.query(
      `INSERT INTO ride_earnings
         (ride_id, tracking_code, recipient_type, recipient_id, recipient_phone,
          amount, currency, status, earned_at, amount_exact)
       VALUES ($1,$2,$3,$4,$5,$6,'HTG','pending',COALESCE($7, NOW()),$8)
       ON CONFLICT (ride_id, recipient_type) DO NOTHING
       RETURNING id`,
      [ride.id, ride.tracking_code, row.type, row.recipient_id, row.phone,
       row.amount, ride.completed_at, row.exact != null ? row.exact : row.amount]);
    recorded += ins.rows.length;
  }
  return { recorded, ride: ride.tracking_code };
}

/* Every eligible ride that has no entitlements yet. Run at boot and on demand;
   the unique constraint means a second run is a no-op rather than a disaster. */
async function backfill(limit = 500) {
  const q = await pool.query(
    `${RIDE_SELECT} WHERE ${ELIGIBLE}
       AND NOT EXISTS (SELECT 1 FROM ride_earnings e WHERE e.ride_id = r.id)
     ORDER BY r.completed_at NULLS LAST LIMIT $1`, [limit]);
  let rides = 0, rows = 0;
  for (const ride of q.rows) {
    const out = await recordForRide(ride.id);
    if (out.recorded) { rides++; rows += out.recorded; }
  }
  return { rides, rows };
}

/* What is owed, grouped the way a daily payout run needs it. Reads only. */
async function owed({ since, until, recipient_type } = {}) {
  /* Qualified with e. for the same reason as ELIGIBLE: this list is reused by
     the byDriver query below, which joins drivers - and d.status would make
     a bare `status` ambiguous. The totals query is given the same alias so one
     WHERE can serve both. */
  const where = [`e.status = 'pending'`];
  const params = [];
  if (since) { params.push(since); where.push(`e.earned_at >= $${params.length}`); }
  if (until) { params.push(until); where.push(`e.earned_at <= $${params.length}`); }
  if (recipient_type) { params.push(recipient_type); where.push(`e.recipient_type = $${params.length}`); }

  const totals = await pool.query(
    `SELECT e.recipient_type, COUNT(*) AS rides, COALESCE(SUM(e.amount),0)::INT AS total
       FROM ride_earnings e WHERE ${where.join(' AND ')}
      GROUP BY e.recipient_type ORDER BY e.recipient_type`, params);

  /* One line per driver - that IS the payout run, in the order it would go out. */
  const byDriver = await pool.query(
    `SELECT e.recipient_id, e.recipient_phone, d.full_name,
            COUNT(*) AS rides, COALESCE(SUM(e.amount),0)::INT AS total
       FROM ride_earnings e LEFT JOIN drivers d ON d.id::text = e.recipient_id::text
      WHERE ${where.join(' AND ')} AND e.recipient_type = 'driver'
      GROUP BY e.recipient_id, e.recipient_phone, d.full_name
      ORDER BY total DESC`, params);

  return {
    totals: totals.rows,
    drivers: byDriver.rows,
    /* Said out loud on every response so nobody reads this as "paid". */
    note: 'These are amounts OWED and recorded. Nothing here has been paid.'
  };
}

module.exports = { recordForRide, backfill, owed, splitFor };
