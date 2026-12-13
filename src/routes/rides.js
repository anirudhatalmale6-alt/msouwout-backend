const express = require('express');
const router = express.Router();

/* ───────────────────────────────────────────────────────────────────────────
   🚨 owner_token NEVER LEAVES EXCEPT WHERE IT IS MEANT TO.

   Found within an hour of shipping the private booking link, by reading a live
   response instead of trusting the design: GET /api/rides/:id does
   `SELECT * FROM ride_requests` and answers anybody. So the whole gate was
   walk-around-able -

     family link -> /track returns ride_id -> GET /api/rides/<ride_id>
                 -> owner_token -> full owner access.

   A secret is only as private as the *least* careful query that touches the
   row, and this table is read by `SELECT *` in a dozen places. Guarding the
   ones I can think of today guards nothing tomorrow.

   So it is DENY BY DEFAULT: every JSON body leaving this router has
   owner_token stripped, recursively, unless the handler has explicitly said
   `res.locals.sendOwnerToken = true`. Exactly ONE does: creating the ride,
   which is the moment she is given it. The owner's /track does not need it -
   it returns her PIN and her details, never the key itself. A route added
   next month is safe without its author having to know this file exists. */
function stripOwnerToken(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) { value.forEach(v => stripOwnerToken(v, depth + 1)); return value; }
  if ('owner_token' in value) delete value.owner_token;
  for (const k of Object.keys(value)) stripOwnerToken(value[k], depth + 1);
  return value;
}
router.use((req, res, next) => {
  const send = res.json.bind(res);
  res.json = body => send(res.locals.sendOwnerToken ? body : stripOwnerToken(body));
  next();
});
const { v4: uuidv4 } = require('uuid');
const pool = require('../db/pool');
const { rideIsTest } = require('../services/testmode');
const pricing = require('../services/pricing');
const ratings = require('../services/ratings');
const earnings = require('../services/earnings');
const dispatch = require('../services/dispatch');
const alerts = require('../services/driverAlerts');

// POST /api/rides/account/delete — user-initiated deletion of a rider's data
// Required by App Store Guideline 5.1.1(v).
router.post('/account/delete', async (req, res) => {
  const client = await pool.connect();
  try {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ error: 'Phone number is required' });
    const clean = phone.replace(/[^0-9+]/g, '');

    const mine = await client.query(
      'SELECT id FROM ride_requests WHERE customer_phone = $1 OR customer_phone = $2',
      [clean, phone.trim()]);
    let ids = mine.rows.map(r => r.id);
    if (!ids.length) return res.json({ deleted: true, rides: 0, note: 'No such account.' });

    /* 🛑 16 Oct 2026 (security audit): this route needs only a phone number,
       and deleting a ride CASCADES to the driver's earnings row - so anybody
       who knew a passenger's number could wipe drivers' pay, payout lines,
       refunds owed and medical claims. Now:
         - a ride still in progress cannot be deleted from under its driver;
         - a ride that carries MONEY (paid, earned, refund owed) is not erased
           but ANONYMISED: her name, numbers and addresses go, the map points
           are blurred to about 1 km, and the money record stays intact;
         - every other ride is deleted exactly as before. */
    const meta = await client.query(
      `SELECT r.id, LOWER(COALESCE(r.status, '')) AS status, LOWER(COALESCE(r.payment_status, '')) AS pay,
              COALESCE(r.refund_due, 0) AS refund_due, COALESCE(r.is_test, false) AS is_test,
              COALESCE(r.internal_test, false) AS internal_test,
              EXISTS (SELECT 1 FROM ride_earnings e WHERE e.ride_id = r.id) AS earned
         FROM ride_requests r WHERE r.id = ANY($1::uuid[])`, [ids]);
    const DONE = ['completed', 'cancelled', 'expired', 'no_driver'];
    if (meta.rows.some(r => !DONE.includes(r.status))) {
      return res.status(409).json({ error: 'You have a ride in progress. Finish or cancel it first, then delete your account.' });
    }
    // a simulated test ride carries no real money: it is deleted (archived above), never kept
    /* ⛔ An INTERNAL test (real money, authorised tester) is kept like any money
       ride - its records are the audit trail Jeffery asked to preserve. */
    const money = meta.rows.filter(r => (!r.is_test || r.internal_test) && (r.pay === 'paid' || r.earned || Number(r.refund_due) > 0)).map(r => r.id);
    if (money.length) {
      await client.query(
        `UPDATE ride_requests
            SET customer_name = 'Deleted account', customer_phone = 'deleted',
                passenger_name = NULL, passenger_phone = NULL, orderer_name = NULL, orderer_phone = NULL,
                pickup_address = NULL, dropoff_address = NULL,
                pickup_lat = ROUND(pickup_lat::numeric, 2), pickup_lng = ROUND(pickup_lng::numeric, 2),
                dropoff_lat = ROUND(dropoff_lat::numeric, 2), dropoff_lng = ROUND(dropoff_lng::numeric, 2),
                updated_at = NOW()
          WHERE id = ANY($1::uuid[])`, [money]);
      console.warn('[RIDER DELETE] anonymised ' + money.length + ' ride(s) that carry money (kept for the drivers\' pay)');
      ids = ids.filter(id => !money.includes(id));
      if (!ids.length) return res.json({ deleted: true, rides: 0, anonymised: money.length });
    }

    await client.query('BEGIN');

    /* ═══ ARCHIVE THE TEST RIDES BEFORE THEY GO ═════════════════════════
       Jeffery, 11 Oct, point 7: "Keep an audit record of simulated rides and
       their results, even when temporary test rides are deleted, without
       including them in real financial reports."

       Every test run deletes its rides at the end, which left no way to
       answer "what did you actually run, and what happened?" except by
       taking my word for it.

       ⛔ Only is_test rides are archived. A REAL passenger deleting her
       account is exercising a right - App Store 5.1.1(v) - and copying her
       ride into another table while telling her it is deleted would be a lie
       in the shape of a feature.
       ⛔ No money column in the archive, and it lives in a table no financial
       query knows about. */
    try {
      await client.query(
        `INSERT INTO test_ride_log
           (ride_id, tracking_code, phone, ride_type, final_status,
            payment_status, driver_phone, booked_at, completed_at, note)
         SELECT r.id, r.tracking_code, r.customer_phone, r.ride_type, r.status,
                r.payment_status, d.phone, r.created_at, r.completed_at,
                'archived on account/delete'
           FROM ride_requests r
           LEFT JOIN drivers d ON d.id = r.driver_id
          WHERE r.id = ANY($1::uuid[]) AND COALESCE(r.is_test,false) = true
            AND COALESCE(r.internal_test,false) = false`,
        [ids]);
    } catch (e) {
      /* ⛔ Never let the archive stop a deletion. The right to erase an
         account outranks my record-keeping. */
      console.error('[TESTLOG] could not archive before delete:', e.message);
    }

    /* 🚨 28 Sep. This was a bare DELETE, and ANY row pointing at the ride made
       it fail with "Delete failed": a safety alert, a shared family link, a GPS
       checkpoint, a message. So a passenger who had ever pressed the panic
       button could NEVER delete her account - and account deletion is App Store
       Guideline 5.1.1(v), the same rule that already forced the driver-side fix.
       I hit it myself clearing up after a live test.

       The tables that point at a ride are read from the catalog rather than
       listed here, so a table added next month cannot quietly re-break this. */
    const refs = await client.query(`
      SELECT tc.table_name, kcu.column_name, col.is_nullable
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_name = tc.constraint_name
        JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name
        JOIN information_schema.columns col
          ON col.table_name = tc.table_name AND col.column_name = kcu.column_name
       WHERE tc.constraint_type = 'FOREIGN KEY'
         AND ccu.table_name = 'ride_requests'
         AND tc.table_name <> 'ride_requests'`);

    const cleared = [];
    for (const r of refs.rows) {
      /* Identifiers come from the catalog, never from the request. A nullable
         column is detached so an accounting row survives; a required one goes,
         because it only exists to describe a ride that is being erased. */
      const sql = r.is_nullable === 'YES'
        ? `UPDATE "${r.table_name}" SET "${r.column_name}" = NULL WHERE "${r.column_name}" = ANY($1::uuid[])`
        : `DELETE FROM "${r.table_name}" WHERE "${r.column_name}" = ANY($1::uuid[])`;
      const out = await client.query(sql, [ids]);
      if (out.rowCount) cleared.push(`${r.table_name}.${r.column_name}:${out.rowCount}`);
    }

    /* payments.subject_id is deliberately NOT a foreign key - a payment is
       taken against a SUBJECT, which may be a ride, an order or a ticket - so
       the catalog above cannot see it. Named here for that reason. ⛔ The
       payment ROW is kept: it is a money record and it outlives the ride. Only
       the link back to the deleted person is cut. */
    const pay = await client.query(
      `UPDATE payments SET subject_id = NULL
        WHERE subject_type = 'ride' AND subject_id = ANY($1::text[])`,
      [ids.map(String)]);
    if (pay.rowCount) cleared.push('payments.subject_id:' + pay.rowCount);

    const del = await client.query('DELETE FROM ride_requests WHERE id = ANY($1::uuid[])', [ids]);
    await client.query('COMMIT');

    console.warn(`[RIDER DELETE] removed ${del.rowCount} ride(s); cleared ${cleared.join(', ') || 'nothing'}`);
    res.json({ deleted: true, rides: del.rowCount, anonymised: money.length, cleared });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('Rider delete error:', err);
    res.status(500).json({ error: 'Delete failed' });
  } finally {
    client.release();
  }
});

// POST /api/rides/calculate — Estimate ride price
router.post('/calculate', async (req, res) => {
  try {
    const { pickup, dropoff, ride_type } = req.body;

    if (!pickup || !dropoff) {
      return res.status(400).json({ error: 'pickup ak dropoff obligatwa' });
    }

    const rideType = (ride_type || 'moto').toLowerCase();
    if (!['car', 'moto'].includes(rideType)) {
      return res.status(400).json({ error: 'ride_type dwe "car" oswa "moto"' });
    }

    let pickupLat, pickupLng, dropoffLat, dropoffLng;

    if (typeof pickup === 'string') {
      [pickupLat, pickupLng] = pickup.split(',').map(Number);
    } else {
      pickupLat = pickup.lat; pickupLng = pickup.lng;
    }

    if (typeof dropoff === 'string') {
      [dropoffLat, dropoffLng] = dropoff.split(',').map(Number);
    } else {
      dropoffLat = dropoff.lat; dropoffLng = dropoff.lng;
    }

    if (isNaN(pickupLat) || isNaN(pickupLng) || isNaN(dropoffLat) || isNaN(dropoffLng)) {
      return res.status(400).json({ error: 'Kòdone yo pa valid' });
    }

    const estimate = await pricing.calculateRide(pickupLat, pickupLng, dropoffLat, dropoffLng, rideType);
    // DASH Protection — flat 25 HTG pot (12.50 rider + 12.50 driver), split 20 fund / 5 MsouWout.
    const cfg = await pricing.getPricingConfig();
    const med = pricing.calculateMedicalFee(estimate.price, cfg);
    estimate.medical_protection = {
      fee: med.medical_fee,           // 25 — full pot
      rider_share: med.rider_share,   // 12.5 — what the rider pays on top
      driver_share: med.driver_share, // 12.5 — deducted from the driver
      dash_share: med.dash_fee,       // 20 — to DASH fund
      msouwout_share: med.msouwout_medical_fee, // 5 — MsouWout cut
      flat: true
    };
    // The rider only pays their 12.50 half on top of the fare.
    estimate.total_with_protection = Math.round(estimate.price + med.rider_share);
    res.json(estimate);
  } catch (err) {
    console.error('Calculate ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// POST /api/rides/request — Request a ride
/* A tracking code must be unique - the column says so. It was built from
 * Date.now() alone, so two passengers ordering in the SAME MILLISECOND produced
 * the SAME code, the second INSERT hit the unique index, and her order came back
 * as a 500 and was simply lost. Measured on the live system before this change:
 * fine at 10 at once, ~15% lost at 20, ~30% lost at 80.
 *
 * The time part keeps codes roughly ordered and short enough to read out; the
 * random tail is what stops the collision. The insert below also retries if one
 * ever does slip through, so nobody is dropped because two codes clashed. */
function newTrackingCode() {
  const t = Date.now().toString(36).toUpperCase().slice(-4);
  const r = Math.random().toString(36).toUpperCase().slice(2, 5);
  return 'MW-' + t + r;
}

router.post('/request', async (req, res) => {
  try {
    const b = req.body || {};
    // The website has always posted riderPhone/pickupAddress/vehicleType while this
    // route read customer_phone/pickup/ride_type, so every order 400'd and the page
    // quietly showed a "searching" screen anyway. Accept both spellings rather than
    // break whichever client is not redeployed yet.
    const customer_phone = b.customer_phone || b.riderPhone || b.phone;
    const customer_name  = b.customer_name  || b.riderName;
    const user_id        = b.user_id;
    const payment_method = b.payment_method;
    const pickup  = b.pickup  != null ? b.pickup  : b.pickupAddress;
    const dropoff = b.dropoff != null ? b.dropoff : b.dropoffAddress;
    const ride_type = b.ride_type || b.vehicleType || b.rideType;
    const price = b.price;
    const { is_delegated, orderer_name, orderer_phone, passenger_name, passenger_phone } = b;

    if (!pickup || !dropoff || !customer_phone) {
      return res.status(400).json({ error: 'pickup, dropoff, ak customer_phone obligatwa' });
    }

    /* ═══ THE CATEGORY (restored Dec 2026, services/categories.js) ═══════
       Moto · Machin · Premium · Blende. Nothing sent = a moto, as always; a
       word the server does not know is REFUSED instead of quietly becoming a
       moto - the fare and the vehicle would both be wrong. */
    const cats = require('../services/categories');
    const askedCat = (b.ride_category != null && b.ride_category !== '') ? b.ride_category : ride_type;
    const rideCategory = (askedCat == null || askedCat === '') ? 'moto' : cats.parseRideCategory(askedCat);
    if (!rideCategory) {
      return res.status(400).json({ error: 'Kalite kous sa a pa egziste. / Unknown ride category.', code: 'unknown_category' });
    }
    const rideType = cats.vehicleClass(rideCategory);
    {
      const catCfg = await pricing.getPricingConfig();
      /* Blende: OFF for public bookings until Jeffery activates it. */
      if (rideCategory === 'blende' && !Number(catCfg.category_blende_public)) {
        return res.status(403).json({ error: 'Blende (VIP) poko disponib. Se sou rezèvasyon sèlman, talè konsa. / Blende is not open for booking yet.', code: 'category_unavailable' });
      }
      if (rideCategory === 'premium' || rideCategory === 'blende') {
        if (rideCategory === 'premium' && !Number(catCfg.category_premium_enabled)) {
          return res.status(403).json({ error: 'Premium pa disponib kounye a. / Premium is not available right now.', code: 'category_unavailable' });
        }
        /* Only when an APPROVED Premium driver is online - otherwise she
           would wait for a car that does not exist. */
        const on = await pool.query(
          `SELECT COUNT(*)::int AS n FROM drivers d
            WHERE d.status = 'approved' AND d.is_online = true AND d.last_seen_at > NOW() - INTERVAL '5 minutes'
              AND COALESCE(d.is_test_account, false) = $1
              AND $2 = ANY(${cats.driverCatsSql('d')})`, [!!rideIsTest(b), rideCategory]);
        /* 13 Dec: Blende too - open to the public, but only bookable while an APPROVED Blende driver is online */
        if (!on.rows[0].n) {
          return res.status(409).json({ error: rideCategory === 'blende'
            ? 'Pa gen chofè Blende disponib kounye a. Kontakte nou pou yon rezèvasyon. / No Blende driver is available right now.'
            : 'Pa gen chofè Premium disponib kounye a. Chwazi Machin oswa eseye pita. / No Premium driver is available right now.', code: 'no_category_driver' });
        }
      }
    }

    // A place is either a point or a sentence. Only a "lat,lng" string or a {lat,lng}
    // object is a point; anything else is what the passenger actually typed, and it is
    // the address — not a broken coordinate — that the driver needs to read.
    function readPlace(value, latHint, lngHint) {
      const num = (v) => (v === null || v === undefined || v === '' ? NaN : Number(v));
      if (value && typeof value === 'object') {
        const la = num(value.lat), ln = num(value.lng);
        if (Number.isFinite(la) && Number.isFinite(ln)) return { lat: la, lng: ln, address: value.address || null };
      }
      if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(value)) {
        const [la, ln] = value.split(',').map(Number);
        return { lat: la, lng: ln, address: null };
      }
      const la = num(latHint), ln = num(lngHint);
      return {
        lat: Number.isFinite(la) ? la : null,
        lng: Number.isFinite(ln) ? ln : null,
        address: typeof value === 'string' ? value.trim() : null
      };
    }

    const from = readPlace(pickup,  b.pickupLat,  b.pickupLng);
    const to   = readPlace(dropoff, b.dropoffLat, b.dropoffLng);
    const pickupLat = from.lat, pickupLng = from.lng;
    const dropoffLat = to.lat,  dropoffLng = to.lng;
    const havePoints = [pickupLat, pickupLng, dropoffLat, dropoffLng].every(Number.isFinite);

    /* ═══ THE SERVER PRICES THE RIDE (Jeffery, 4 Dec: "All prices are
       calculated and validated on the server") ═══════════════════════════
       Until now the page computed the fare and the server only refused one
       under 80% of base + distance: A/C, extras and surge were taken on trust
       and nothing capped a price from above. Now the server computes the SAME
       fare from the same inputs (pricing.computeRideFare - the page copies its
       order of operations) and that is the price. The page's figure is only a
       check that the passenger saw what she is being charged:
         - it matches (±1 HTG for rounding)  -> booked at the server's fare
         - it does not                       -> 409 price_changed with the
           server's fare; the page shows it and she confirms again.
       Surge is the server's own, current one. */
    const config = await pricing.getPricingConfig();
    const trip = (b.tripType === 'round' || b.roundTrip === true) ? 2 : 1;
    let distanceKm;
    if (havePoints) {
      distanceKm = pricing.pageDistanceKm(pickupLat, pickupLng, dropoffLat, dropoffLng, config);
    } else {
      /* Written addresses: the server cannot measure, so it takes the
         distance the page measured (it sends both legs for a round trip),
         bounded. The minimum fare still applies. */
      const km = Number(b.distance_km) / trip;
      distanceKm = Number.isFinite(km) && km > 0 ? Math.min(Math.max(km, 0.5), 200) : 3;
      distanceKm = parseFloat(distanceKm.toFixed(1));
    }
    const surgeInfo = await pricing.getDynamicSurge(config, rideCategory);
    const ac = rideType === 'car' && (b.acRequested === true || b.ac === true);
    const exIn = (b.extras && typeof b.extras === 'object') ? b.extras : {};
    const extrasSel = { extra_stop: rideType === 'car' && !!exIn.extra_stop,
                        luggage: rideType === 'car' && !!exIn.luggage };
    /* extra passengers the server will actually register (same filter as below) */
    const paxCfg = pricing.calculateExtraPassenger(config, rideType);
    const paxCount = paxCfg.configured && Array.isArray(b.extra_passengers)
      ? Math.min(b.extra_passengers.filter(p => p && String(p.name || '').trim() &&
          String(p.phone || '').replace(/\D/g, '').length >= 8).length, paxCfg.max)
      : 0;
    const priced = pricing.computeRideFare(config, { rideType: rideCategory, km: distanceKm, surge: surgeInfo.multiplier,
                                                     ac, extras: extrasSel, extraPax: paxCount, trip });
    const estimate = { distance_km: distanceKm * trip, duration_min: pricing.estimateDuration(distanceKm * trip),
                       price: priced.ride_fare };

    const sentPrice = (price == null || price === '') ? 0 : Number(price);   // 0 / absent = the server prices it
    if (sentPrice !== 0) {
      if (b.fare_v === 2) {
        if (!(Math.abs(sentPrice - priced.ride_fare) <= 1)) {
          return res.status(409).json({ error: 'Pri a chanje: ' + priced.ride_fare + ' HTG. Konfime ankò. / The price changed to ' + priced.ride_fare + ' HTG - please confirm again.',
            code: 'price_changed', server_price: priced.ride_fare,
            surge_pct: Math.round((surgeInfo.pct || 0) * 100), distance_km: distanceKm });
        }
      } else {
        /* A page loaded BEFORE this version (no fare_v, no extras list) is
           still bounded on both sides: at least the plain fare with no surge
           and no extras, at most the fare with the highest surge and every
           extra it could have ticked. Removable once old tabs are gone. */
        const lo = pricing.computeRideFare(config, { rideType: rideCategory, km: distanceKm, surge: 1, ac: false, extras: {}, extraPax: 0, trip }).ride_fare;
        const hi = pricing.computeRideFare(config, { rideType: rideCategory, km: distanceKm, surge: 1 + (Number(config.max_surge_pct) || 0), ac: rideType === 'car',
          extras: { extra_stop: true, luggage: true }, extraPax: paxCfg.configured ? paxCfg.max : 0, trip }).ride_fare;
        if (!(sentPrice >= Math.floor(lo * 0.99) && sentPrice <= Math.ceil(hi * 1.01))) {
          return res.status(409).json({ error: 'Pri a chanje. Rechaje paj la epi rekòmande. / The price changed - please reload and book again.',
            code: 'price_below_fare', min_price: lo, max_price: hi, server_price: priced.ride_fare });
        }
      }
    }
    /* The server's fare for a current page; for an old page its in-range figure. */
    const finalPrice = Math.round(b.fare_v === 2 || sentPrice === 0 ? priced.ride_fare : sentPrice);
    const commission = pricing.calculateCommission(finalPrice, config);   // adjusted below for a first-ride discount
    const fareMeta = { ac, extras: extrasSel, extra_pax: paxCount, trip,
                       surge_pct: Math.round((surgeInfo.pct || 0) * 10000) / 100,
                       adjust_pct: Math.round((Number(config.ride_fare_adjust_pct) || 0) * 10000) / 100 };

    // DASH Protection & Medical Assistance — MANDATORY on every ride.
    // Flat 25 HTG pot (12.50 rider + 12.50 driver), split 20 to DASH fund / 5 to MsouWout.
    const wantsMedical = true;
    const med = pricing.calculateMedicalFee(finalPrice, config);
    const medicalFee = med.medical_fee;            // 25 — full pot
    const dashFee = med.dash_fee;                  // 20 — DASH fund
    const msouwoutMedicalFee = med.msouwout_medical_fee; // 5 — MsouWout cut
    const driverDashShare = med.driver_share;      // 12.5 — deducted from driver at payout

    /* ═══ SHARED MOTO: WHO ELSE IS ON IT ════════════════════════════════
       The booking page has offered "Pasaje anplis (+50 HTG)" for months and
       the 50 has always been billed inside the fare - but the second person
       was never sent to the server, so they paid and were not covered, and
       DASH got nothing for them.

       ⛔ A name AND a phone or the row is dropped. The whole point is that
       DASH can identify the person in an ambulance; an extra passenger with
       no name is worth nothing to them and would quietly inflate what DASH is
       owed. Dropped silently rather than failing the booking: a ride must
       never be lost over a missing middle name.

       ⛔ Capped at 2. A moto carries a driver and at most two passengers in
       practice, and an unbounded list is a free way to make the platform owe
       DASH any number it likes. */
    /* 🚨 PER VEHICLE, and refused outright when that vehicle has no shared-ride
       fee configured. A car extra passenger registered against a fee of 0
       would leave DASH owed 13 that nobody paid, and it would come out of the
       driver. See pricing.extra_passenger_fee_car. */
    const perHead = pricing.calculateExtraPassenger(config, rideType);
    const extraPax = (perHead.configured && Array.isArray(req.body.extra_passengers)
      ? req.body.extra_passengers : [])
      .map(p => ({
        name: String((p && p.name) || '').trim().slice(0, 120),
        phone: String((p && p.phone) || '').trim().slice(0, 40)
      }))
      .filter(p => p.name && p.phone.replace(/\D/g, '').length >= 8)
      .slice(0, perHead.max);
    if (!perHead.configured && (req.body.extra_passengers || []).length) {
      console.warn('[DASH] extra passengers sent for a ' + rideType +
                   ' but no shared-ride fee is configured for it - ignored.');
    }

    /* ═══ SCHEDULED RIDE (4 Nov 2026, "bring back the Schedule A Ride feature and make sure it works") ═══
       Her date + time (Haiti clock) from the "Pita" choice. Stored, and the ride waits as 'scheduled' - off every
       driver screen - until dispatch.releaseScheduled() puts it on the board RELEASE_BEFORE_MIN before. */
    let scheduledAt = null;
    if (b.timeMode === 'later' || b.scheduled === true || b.scheduledDate || b.scheduled_at) {
      scheduledAt = b.scheduled_at ? new Date(b.scheduled_at) : dispatch.haitiToUtc(b.scheduledDate, b.scheduledTime);
      if (!scheduledAt || isNaN(scheduledAt.getTime())) {
        return res.status(400).json({ error: 'Chwazi dat ak lè kous la. / Pick the date and time of the ride.', code: 'schedule_invalid' });
      }
      const ahead = (scheduledAt.getTime() - Date.now()) / 60000;
      if (ahead < dispatch.SCHEDULE_MIN_AHEAD_MIN) {
        return res.status(400).json({ error: 'Pou yon kous pwograme, chwazi yon lè omwen ' + dispatch.SCHEDULE_MIN_AHEAD_MIN + ' minit pi devan. Pou kounye a, chwazi "Kounye a". / Pick a time at least ' + dispatch.SCHEDULE_MIN_AHEAD_MIN + ' minutes ahead, or choose "Now".', code: 'schedule_too_soon', min_minutes: dispatch.SCHEDULE_MIN_AHEAD_MIN });
      }
      if (ahead > dispatch.SCHEDULE_MAX_AHEAD_DAYS * 1440) {
        return res.status(400).json({ error: 'Ou ka pwograme yon kous jiska ' + dispatch.SCHEDULE_MAX_AHEAD_DAYS + ' jou davans. / Up to ' + dispatch.SCHEDULE_MAX_AHEAD_DAYS + ' days ahead.', code: 'schedule_too_far' });
      }
    }

    // Delegation validation
    const delegated = is_delegated === true;
    if (delegated && (!passenger_name || !passenger_phone)) {
      return res.status(400).json({ error: 'passenger_name ak passenger_phone obligatwa pou kous delegasyon' });
    }

    const rideId = uuidv4();
    let trackingCode = newTrackingCode();
    const ridePin = String(Math.floor(1000 + Math.random() * 9000));
    /* The passenger's private key to her own booking. 32 hex characters from
       the OS random source - it is the only thing standing between a
       forwarded family link and her name, her number and her PIN, so it must
       not come from Math.random(). Returned exactly once, at creation. */
    /* 🚨 28 Sep: "Cash must NOT come back. MsouWout is cashless."
       Wilkendy's ride was recorded as cash, because the default was cash and
       nothing refused it. The server decides now - a request asking for cash
       gets a digital method, it does not get a cash ride. */
    const DIGITAL = ['moncash', 'natcash', 'all'];
    const asked = String(payment_method || '').toLowerCase().trim();
    const chosenMethod = DIGITAL.includes(asked) ? asked : 'moncash';
    if (asked && !DIGITAL.includes(asked)) {
      console.warn(`[RIDES] refused payment_method "${asked}" - MsouWout is cashless`);
    }

    const ownerToken = require('crypto').randomBytes(16).toString('hex');

    /* ⛔ NO DUPLICATE BOOKINGS. The browser sends the same id for every retry
       of one booking attempt. If we have already made that ride, hand the SAME
       one back - key and all - instead of booking a second car. Checked before
       the insert for the common case, and caught again on the unique index
       below for the case where two retries arrive at once. */
    const clientReqId = String((req.body || {}).client_request_id || '').slice(0, 64) || null;
    if (clientReqId) {
      const seen = await pool.query(
        `SELECT id, tracking_code, ride_pin, owner_token, status, price,
                total_with_protection, pickup_address, dropoff_address
           FROM ride_requests WHERE client_request_id = $1`, [clientReqId]);
      if (seen.rows.length) {
        const r0 = seen.rows[0];
        console.warn(`[RIDES] replayed booking ${clientReqId} -> ${r0.tracking_code}`);
        res.locals.sendOwnerToken = true;
        return res.status(201).json({
          ride_id: r0.id, tracking_code: r0.tracking_code, ride_pin: r0.ride_pin,
          owner_token: r0.owner_token, status: r0.status, price: r0.price,
          total_with_protection: r0.total_with_protection,
          pickup_address: r0.pickup_address, dropoff_address: r0.dropoff_address,
          duplicate: true, message: 'Kous ou deja anrejistre.'
        });
      }
    }

    // Rider pays the fare plus only their 12.50 DASH half.
    /* ═══ PARTNER + FIRST-RIDE DISCOUNT (Dec 2026, services/partners.js) ═══
       A code typed in the booking links a NEW number to its partner (first
       partner wins). If that partner's discount is ON and this is the
       number's first ride, 10% comes off the RIDE FARE - not DASH, not the
       extras. MsouWout absorbs it: `price` and the driver's earning stay on
       the full fare; only MsouWout's commission and what the passenger pays
       go down. Taken atomically for THIS ride; a cancelled or refunded ride
       gives it back. */
    const partnersSvc = require('../services/partners');
    const deviceId = String(b.device_id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || null;
    let discountAmount = 0, discountPct = 0, discountPartner = null, passengerPartner = null, discountPartnerName = null;
    try {
      if (b.partner_code) await partnersSvc.claim(customer_phone, b.partner_code, { source: 'code', device: deviceId });
      const link = await partnersSvc.linkFor(customer_phone);
      if (link) passengerPartner = link.partner_code;
      const rsv = await partnersSvc.reserveDiscount(customer_phone, deviceId, rideId);
      if (rsv.pct > 0) {
        discountPct = rsv.pct;
        discountAmount = Math.round(priced.fare * priced.trip * rsv.pct / 100);
        discountPartner = rsv.partner_code;
        discountPartnerName = rsv.state && rsv.state.partner_name;
        commission.platform_fee = Math.max(0, commission.platform_fee - discountAmount);
      }
    } catch (e) {
      /* a partner problem must never lose a booking: she pays the normal fare */
      console.error('[PARTNER] discount/link failed for ' + trackingCode + ': ' + e.message);
      discountAmount = 0; discountPartner = null;
    }
    const totalWithProtection = Math.round(finalPrice - discountAmount + med.rider_share);

    /* Retry on a duplicate tracking code (Postgres 23505) rather than letting
       one collision become a lost passenger. Any other error still propagates. */
    let inserted = false;
    for (let attempt = 0; attempt < 3 && !inserted; attempt++) {
      try {
        await insertRide();
        inserted = true;
      } catch (e) {
        if (e && e.code === '23505' && attempt < 2) { trackingCode = newTrackingCode(); continue; }
        throw e;
      }
    }

    /* The extra passengers, once the ride they belong to exists.
       ⛔ coverage_active stays FALSE here. It is set in one place only -
       services/payments.js, when the gateway confirms the money. Registered
       is not covered. */
    if (extraPax.length) {
      const per = perHead;
      for (const p of extraPax) {
        try {
          await pool.query(
            `INSERT INTO ride_extra_passengers
               (ride_id, name, phone, phone_key, fee, dash_fee, driver_fee, msouwout_fee)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [rideId, p.name, p.phone,
             p.phone.replace(/\D/g, '').slice(-8),
             per.fee, per.dash_fee, per.driver_fee, per.msouwout_fee]);
        } catch (e) {
          /* One bad row must not lose the ride. It is logged loudly because a
             passenger who thinks they are covered and is not is the exact
             failure this feature exists to prevent. */
          console.error('[DASH] could not register extra passenger on ' +
                        trackingCode + ': ' + e.message);
        }
      }
    }

    async function insertRide() {
    return pool.query(
      `INSERT INTO ride_requests
       (id, customer_name, customer_phone, user_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
        ride_type, distance_km, duration_min, price, platform_fee, driver_earning,
        payment_method, tracking_code, ride_pin, status,
        medical_protection, medical_fee, dash_fee, msouwout_medical_fee, driver_dash_share, total_with_protection,
        is_delegated, orderer_name, orderer_phone, passenger_name, passenger_phone,
        pickup_address, dropoff_address, owner_token, client_request_id,
        is_test, scheduled_at,
        ac_requested, fare_extras, surge_pct, fare_adjust_pct, ride_category,
        discount_amount, discount_partner, passenger_partner,
        created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$34,
               $18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$35,
               $36,$37,$38,$39,$40,$41,$42,$43,NOW())`,
      [rideId, customer_name || 'Kliyan', customer_phone, user_id || null,
       pickupLat, pickupLng, dropoffLat, dropoffLng,
       rideType, estimate.distance_km, estimate.duration_min, finalPrice,
       commission.platform_fee, commission.driver_earning,
       chosenMethod, trackingCode, ridePin,
       wantsMedical, medicalFee, dashFee, msouwoutMedicalFee, driverDashShare, totalWithProtection,
       delegated, delegated ? (orderer_name || customer_name || 'Kliyan') : null,
       delegated ? (orderer_phone || customer_phone) : null,
       delegated ? passenger_name : null, delegated ? passenger_phone : null,
       from.address, to.address, ownerToken, clientReqId,
       /* 🔑 Decided from the PHONE NUMBER, never from anything the caller
          sends. A real customer cannot book a free ride. See
          services/testmode.js. */
       rideIsTest(req.body),
       scheduledAt ? 'scheduled' : 'searching', scheduledAt,
       fareMeta.ac, JSON.stringify({ extras: fareMeta.extras, extra_pax: fareMeta.extra_pax, trip: fareMeta.trip }),
       fareMeta.surge_pct, fareMeta.adjust_pct, rideCategory,
       discountAmount, discountPartner, passengerPartner]
    );
    }

    const response = {
      ride_id: rideId,
      tracking_code: trackingCode,
      ride_pin: ridePin,
      /* ⚠️ One of only two responses allowed to carry it - see the strip
         middleware at the top of this file. The ordering app keeps it and puts
         it in the passenger's own link; nothing else can ask for it later. */
      owner_token: ownerToken,
      status: scheduledAt ? 'scheduled' : 'searching',
      scheduled_at: scheduledAt,
      pickup_address: from.address,
      dropoff_address: to.address,
      distance_km: estimate.distance_km,
      duration_min: estimate.duration_min,
      price: finalPrice,
      ride_category: rideCategory,
      platform_fee: commission.platform_fee,
      driver_earning: commission.driver_earning,
      payment_method: chosenMethod,
      message: scheduledAt ? 'Kous ou pwograme. N ap chèche chofè a ' + dispatch.RELEASE_BEFORE_MIN + ' minit anvan lè a.' : 'Ap chèche chofè...'
    };
    if (scheduledAt) response.release_before_min = dispatch.RELEASE_BEFORE_MIN;

    response.medical_protection = true;
    response.medical_fee = medicalFee;
    response.dash_fee = dashFee;
    response.msouwout_medical_fee = msouwoutMedicalFee;
    response.driver_dash_share = driverDashShare;
    response.total_with_protection = totalWithProtection;
    if (discountAmount > 0) {
      response.discount_amount = discountAmount;
      response.discount_pct = discountPct;
      response.discount_partner_name = discountPartnerName;
    }
    /* So the confirmation screen can say who is covered and for how much,
       instead of the passenger having to trust that the 50 did something. */
    if (extraPax.length) {
      response.extra_passengers = extraPax.map(p => ({
        name: p.name, phone: p.phone,
        fee: perHead.fee, dash_fee: perHead.dash_fee,
        coverage_active: false            /* until the gateway confirms */
      }));
    }

    if (delegated) {
      response.is_delegated = true;
      response.orderer = { name: orderer_name || customer_name || 'Kliyan', phone: orderer_phone || customer_phone };
      response.passenger = { name: passenger_name, phone: passenger_phone };
      response.share_link = `${req.protocol}://${req.get('host')}/api/rides/${trackingCode}/track`;
    }

    /* 🚨 Tell her NOW if there is realistically nobody to come. The ride is
       still created - she may want to wait anyway, and refusing outright would
       lose a fare we could have served ten minutes later - but she is told the
       truth instead of watching a spinner for five hours. */
    if (!scheduledAt) try {
      const cov = await dispatch.coverage(pickupLat, pickupLng, rideType);
      response.coverage = cov;
      if (!cov.covered) {
        response.no_driver_nearby = true;
        response.no_driver_message =
          cov.reason === 'too_far'
            ? `Chofè ki pi pre a a ${cov.nearest_km} km. Sa ka pran anpil tan. Ou ka tann, oswa ekri nou sou WhatsApp.`
            : 'Nou pa wè okenn chofè toupre ou kounye a. Ou ka tann, oswa ekri nou sou WhatsApp.';
        await pool.query('UPDATE ride_requests SET no_driver_warned = true WHERE id = $1', [rideId]);
        console.warn(`[DISPATCH] ${trackingCode} booked with no driver in range (online=${cov.drivers_online}, nearest=${cov.nearest_km}km)`);
      }
    } catch (e) {
      /* A coverage check that fails must never stop a booking. */
      console.error('[DISPATCH] coverage check failed:', e.message);
    }

    /* ⛔ Not awaited. A slow push service must never make her booking slow,
       and a broken one must never make it fail. The driver board is still the
       system of record; this only means he does not have to be staring at it. */
    /* a scheduled ride is announced when it is released (dispatch.releaseScheduled), not days early */
    if (!scheduledAt) alerts.alertNewRide({
      id: rideId, tracking_code: trackingCode, price: finalPrice,
      pickup_address: from.address, dropoff_address: to.address,
      /* 🚨 Without this, every test ride pushes "Nouvo kous" to every real
         driver in Haiti. See the note in services/driverAlerts.js. */
      is_test: rideIsTest(req.body),
      ride_type: rideType, ride_category: rideCategory
    }).catch(e => console.error('[ALERTS] could not notify drivers:', e.message));

    res.locals.sendOwnerToken = true;      // creating the ride: she must receive it
    res.status(201).json(response);
  } catch (err) {
    /* 23505 = unique_violation on client_request_id: two retries of the SAME
       booking arrived close enough together that both passed the check above.
       The first one won and made the ride; this one must hand back that ride,
       not an error and certainly not a second car. */
    if (err && err.code === '23505' && /client_request/.test(err.constraint || err.detail || '')) {
      try {
        const again = await pool.query(
          `SELECT id, tracking_code, ride_pin, owner_token, status, price,
                  total_with_protection, pickup_address, dropoff_address
             FROM ride_requests WHERE client_request_id = $1`,
          [String((req.body || {}).client_request_id || '').slice(0, 64)]);
        if (again.rows.length) {
          const r1 = again.rows[0];
          console.warn(`[RIDES] duplicate booking race resolved -> ${r1.tracking_code}`);
          res.locals.sendOwnerToken = true;
          return res.status(201).json({
            ride_id: r1.id, tracking_code: r1.tracking_code, ride_pin: r1.ride_pin,
            owner_token: r1.owner_token, status: r1.status, price: r1.price,
            total_with_protection: r1.total_with_protection,
            pickup_address: r1.pickup_address, dropoff_address: r1.dropoff_address,
            duplicate: true, message: 'Kous ou deja anrejistre.'
          });
        }
      } catch (e2) { console.error('duplicate replay failed:', e2.message); }
    }
    console.error('Request ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// POST /api/rides/history — User login / ride history by phone (public)
router.post('/history', async (req, res) => {
  try {
    const { phone } = req.body;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    const clean = phone.replace(/[^0-9+]/g, '');
    const result = await pool.query(`
      SELECT id, customer_name, ride_type, status, price, payment_method,
             tracking_code, created_at, completed_at, started_at,
             distance_km, duration_min
      FROM ride_requests
      WHERE customer_phone = $1 OR customer_phone = $2
      ORDER BY created_at DESC LIMIT 30
    `, [clean, phone.trim()]);

    const name = result.rows.length > 0 ? result.rows[0].customer_name : null;

    res.json({
      customer_name: name,
      phone: clean,
      total_rides: result.rows.length,
      rides: result.rows
    });
  } catch (err) {
    console.error('Ride history error:', err);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
});

/* GET /api/rides/reports/attention — the rides a PERSON has to settle (admin).
 *
 * Two kinds, and neither may be decided by a timer:
 *   - she paid and no driver ever came (needs a refund decision)
 *   - a driver started a ride and never finished it (needs the truth about
 *     whether it happened, and it is silently keeping him from taking work)
 *
 * 🚨 The first list already existed and was called from nowhere at all. A
 * report nobody reads is not a report. */
/* GET /api/rides/admin/problems?status=open - admin only (adminOnly list).
   ⚠️ MUST stay above GET /:id, which would otherwise swallow "admin". */
/* GET /api/rides/admin/driver-scores - admin only (adminOnly list).
   ⚠️ Above GET /:id like /admin/problems. */
router.get('/admin/driver-scores', async (req, res) => {
  try {
    res.json({ drivers: await ratings.allScores(), low_below: ratings.LOW_SCORE, min_ratings: ratings.MIN_RATINGS });
  } catch (err) {
    console.error('driver scores error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.get('/admin/problems', async (req, res) => {
  try {
    const status = ['open', 'reviewed', 'all'].includes(req.query.status) ? req.query.status : 'open';
    const q = await pool.query(
      `SELECT p.*, r.status AS ride_status, r.payment_status, r.started_at, r.completed_at,
              r.price, r.total_with_protection, r.refund_due, r.refund_status, r.customer_phone,
              d.full_name AS driver_name, d.phone AS driver_phone
         FROM ride_problems p
         JOIN ride_requests r ON r.id = p.ride_id
         LEFT JOIN drivers d ON d.id = r.driver_id
        ${status === 'all' ? '' : 'WHERE p.status = $1'}
        ORDER BY p.created_at DESC LIMIT 200`,
      status === 'all' ? [] : [status]);
    res.json({ problems: q.rows, count: q.rows.length });
  } catch (err) {
    console.error('problems list error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.get('/reports/attention', async (req, res) => {
  try {
    res.json(await dispatch.needsAttention());
  } catch (err) {
    console.error('Attention report error:', err);
    res.status(500).json({ error: 'Failed to build the report' });
  }
});

// GET /api/rides/reports/money — Money split & settlement report (admin)
// Every completed ride contributes three lines: driver payout, DASH fund, MsouWout revenue.
// Defaults to the last 24 hours (the payout/settlement window) plus a 7-day daily series.
/* ═══ THE DASH PARTNER PORTAL ════════════════════════════════════════════
   Jeffery, 6 Oct 2026: "I have a meeting with dash and need to show them their
   dashboard and how it worked especially we made 2 real paid rides already."

   The portal page showed ZEROS, because it never asked the server anything -
   it was a static mock-up. He was about to present it to the partner it was
   built for, after two real rides had already collected their fee.

   🔑 WHAT THIS DELIBERATELY DOES NOT RETURN: no passenger name, no telephone
   number, no address, no driver name. DASH is owed a FEE, not a ride history.
   Aggregates and a reference code are everything the partner needs to reconcile
   a bank transfer, and nothing more.

   Guarded by DASH_PORTAL_KEY so the ride volume of the whole company is not a
   public figure. Fails CLOSED when the key is unset.                          */
router.get('/dash/summary', async (req, res) => {
  try {
    const expected = process.env.DASH_PORTAL_KEY;
    if (!expected) return res.status(503).json({ error: 'portal not configured' });
    const given = String(req.get('x-dash-key') || req.query.k || '');
    const a = Buffer.from(given), b = Buffer.from(expected);
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    /* ⚠️ CORRECTING WHAT THIS COMMENT USED TO SAY. It read "dash_fee is the
       WHOLE protection pot" - it is not. dash_fee is DASH's 80% share (20).
       medical_fee is the pot (25). Getting those two the wrong way round is
       how the dashboard ended up labelling DASH's 120 as "fees collected at
       25 HTG per ride", which for 6 rides should read 150.

       The pot per ride is 25 = 13 from the passenger + 12 from the driver.
       Both halves are returned below so the partner can see the whole sum
       rather than being asked to trust it. */
    /* 🚨🚨 ONLY RIDES THAT WERE ACTUALLY PAID COUNT AS MONEY OWED.
       The first version of this counted every COMPLETED ride with protection
       on it - which swept in the September test rides, and would have shown
       the partner 9 rides and 180 HTG when two rides had genuinely been paid.
       A fee is owed when a passenger has paid it, not when somebody pressed
       Fini on a test. Both figures are returned so the difference is visible
       rather than hidden. */
    const PAID = "LOWER(COALESCE(payment_status,'')) = 'paid'";
    const totals = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE ${PAID})::int                       AS rides,
              COALESCE(SUM(dash_fee)       FILTER (WHERE ${PAID}),0)::int AS collected,
              COALESCE(SUM(medical_fee)    FILTER (WHERE ${PAID}),0)::int AS pot,
              /* What the PASSENGER actually handed over, taken from the row
                 rather than assumed: the difference between what she was
                 billed and the fare. 13 per ride, not 12.50 - see
                 services/pricing.js calculateMedicalFee. */
              COALESCE(SUM(GREATEST(COALESCE(total_with_protection,0) - COALESCE(price,0), 0))
                       FILTER (WHERE ${PAID}),0)::int                      AS rider_share_collected,
              /* Jeffery, 8 Oct: "Display the 13 HTG DASH allocation
                 separately in our accounting and DASH reports." Its own
                 column, never folded into the 25-pot figures above, so the
                 partner can see the two streams apart. Only COVERED extra
                 passengers count - a registered but unpaid one earns DASH
                 nothing. */
              /* ⚠️ The per-ride subquery has to sit INSIDE the aggregate.
                 Written the other way round it references ride_requests.id in
                 an aggregated SELECT, which Postgres rejects outright - and
                 this endpoint is what the partner is looking at. */
              COALESCE(SUM((SELECT COALESCE(SUM(x.dash_fee),0)
                              FROM ride_extra_passengers x
                             WHERE x.ride_id = ride_requests.id
                               AND x.coverage_active = true))
                       FILTER (WHERE ${PAID}),0)::int                      AS extra_dash,
              COALESCE(SUM((SELECT COUNT(*) FROM ride_extra_passengers x
                             WHERE x.ride_id = ride_requests.id
                               AND x.coverage_active = true))
                       FILTER (WHERE ${PAID}),0)::int                      AS extra_pax,
              COUNT(*)::int                                              AS rides_all,
              COALESCE(SUM(dash_fee),0)::int                             AS collected_all,
              MIN(completed_at) FILTER (WHERE ${PAID})                   AS first_ride,
              MAX(completed_at) FILTER (WHERE ${PAID})                   AS last_ride
         FROM ride_requests
        WHERE status='completed' AND COALESCE(medical_protection,false)=true
          /* 🚨 A test ride is not money. See db/init.js. */
          AND COALESCE(is_test,false) = false`);

    const monthly = await pool.query(
      `SELECT to_char(date_trunc('month', completed_at),'YYYY-MM') AS period,
              COUNT(*)::int                          AS rides,
              COALESCE(SUM(dash_fee),0)::int         AS collected,
              /* The pot for the month, so the statement can show the 25 and
                 the 20 as two different columns instead of printing DASH's
                 share twice under two different headings. */
              COALESCE(SUM(medical_fee),0)::int      AS pot
         FROM ride_requests
        WHERE status='completed' AND COALESCE(medical_protection,false)=true
          AND LOWER(COALESCE(payment_status,'')) = 'paid'
          AND COALESCE(is_test,false) = false
        GROUP BY 1 ORDER BY 1 DESC LIMIT 24`);

    /* Reference code and amount only - enough to tie a transfer to a ride. */
    const recent = await pool.query(
      `SELECT tracking_code, completed_at, COALESCE(dash_fee,0)::int AS fee,
              LOWER(COALESCE(payment_status,'')) AS paid_status
         FROM ride_requests
        WHERE status='completed' AND COALESCE(medical_protection,false)=true
          AND LOWER(COALESCE(payment_status,'')) = 'paid'
          AND COALESCE(is_test,false) = false
        ORDER BY completed_at DESC LIMIT 20`);

    /* ═══ WHO WAS ON THE RIDE WHEN SOMETHING HAPPENED ═══════════════════
       Jeffery, 7 Oct, relaying Dr Laroche: "They also wanna get the name of
       drivers and passengers so they know if there is an accident."

       🔑 ONLY ON RIDES WITH AN ALERT. Not a roster of everybody who has ever
       ridden. DASH is the medical partner: an insurer sees the people on the
       claim, not the whole customer book. Scoping it this way is what makes
       handing over a passenger's name to a third party defensible to that
       passenger - and widening it later is one WHERE clause, so there is no
       reason to over-share today.

       🚨 The count used to be every ride with any safety_state, and
       safety_state is 'monitoring' as well as 'emergency'. A silent check-in
       is not an accident. They are now counted separately, because "1
       incident" on a partner's screen with no detail under it is exactly the
       contradiction this endpoint existed to create: the tile said 1 while
       the section below said "Aucun incident déclaré". */
    const incidents = await pool.query(
      `SELECT r.tracking_code, r.safety_state, r.safety_at, r.created_at,
              r.status, r.pickup_address, r.dropoff_address,
              LOWER(COALESCE(r.payment_status,'')) = 'paid'        AS protection_paid,
              COALESCE(r.medical_protection,false)                 AS protected,
              COALESCE(NULLIF(r.passenger_name,''), r.customer_name) AS passenger_name,
              COALESCE(NULLIF(r.passenger_phone,''), r.customer_phone) AS passenger_phone,
              r.is_delegated, r.orderer_name, r.orderer_phone,
              d.full_name AS driver_name, d.phone AS driver_phone,
              d.vehicle_type, d.license_plate,
              /* Jeffery, 8 Oct: "Show the additional passenger's information
                 in the DASH dashboard when an incident occurs." Everyone on
                 the vehicle, in one row, so nobody is missed at the scene.
                 ⛔ Only the covered ones - an unpaid extra passenger is not
                 DASH's to treat and must not be presented as if they were. */
              COALESCE((SELECT json_agg(json_build_object(
                          'name', x.name, 'phone', x.phone,
                          'dash_fee', x.dash_fee,
                          'covered', x.coverage_active)
                          ORDER BY x.created_at)
                          FROM ride_extra_passengers x
                         WHERE x.ride_id = r.id
                           AND x.coverage_active = true), '[]'::json) AS extra_pax
         FROM ride_requests r
         LEFT JOIN drivers d ON r.driver_id = d.id
        WHERE r.safety_state IS NOT NULL AND r.safety_state <> ''
        ORDER BY COALESCE(r.safety_at, r.created_at) DESC
        LIMIT 50`);

    const incRows = incidents.rows.map(r => ({
      tracking_code: r.tracking_code,
      /* 'emergency' is a raised alarm. 'monitoring' is a check-in that was
         not answered. Named rather than merged so the partner can tell a real
         call-out from a precaution. */
      level: r.safety_state,
      at: r.safety_at || r.created_at,
      ride_status: r.status,
      protected: !!r.protected,
      protection_paid: !!r.protection_paid,
      pickup: r.pickup_address || '',
      dropoff: r.dropoff_address || '',
      passenger: { name: r.passenger_name || '', phone: r.passenger_phone || '' },
      /* When somebody ordered the ride FOR another person, the person in the
         ambulance is the passenger and the person to telephone is often the
         orderer. Both, or the call goes to the wrong one. */
      ordered_by: r.is_delegated
        ? { name: r.orderer_name || '', phone: r.orderer_phone || '' } : null,
      driver: { name: r.driver_name || '', phone: r.driver_phone || '',
                vehicle: r.vehicle_type || '', plate: r.license_plate || '' },
      /* Jeffery: "The DASH dashboard must distinguish between the original
         passenger and additional shared-ride passengers." They are a separate
         list, never merged into `passenger`. */
      extra_passengers: Array.isArray(r.extra_pax) ? r.extra_pax : []
    }));
    const emergencies = incRows.filter(r => r.level === 'emergency').length;

    const t = totals.rows[0];
    /* The driver's half is the remainder of the pot, which is also exactly
       what services/earnings.js deducts from him. Deriving it rather than
       summing driver_dash_share on purpose: that column holds 12.50 on rows
       created before 7 Oct, while the ledger has always deducted 12. The pot
       and the two halves must agree, and this is the figure that does. */
    const riderPaid = t.rider_share_collected;
    const driverPaid = t.pot - riderPaid;
    res.json({
      rides: t.rides, collected: t.collected,
      /* The full protection pot - 25 a ride. This is the number that goes with
         the words "25 HTG per ride"; `collected` is DASH's 80% of it. */
      pot: t.pot,
      rider_share_collected: riderPaid,
      driver_share_collected: driverPaid,
      /* The shared-moto stream, kept apart from the 25-pot figures above on
         purpose - "Display the 13 HTG DASH allocation separately". */
      extra_passengers: t.extra_pax,
      extra_passenger_dash: t.extra_dash,
      /* 🚨 ONE RATE WAS A LIE THE MOMENT CARS WENT LIVE. This published the
         moto figures only - 50/13/27/10 - while a car passenger is 75 and
         splits 13/15/47. A partner reading one number and settling against
         another is the exact mistake the "25 HTG/course" tile made. Both are
         published, derived from pricing so they cannot drift. The 13 is the
         same for both, which is the number DASH actually cares about. */
      extra_passenger_rate: (() => {
        const m = pricing.calculateExtraPassenger(null, 'moto');
        const c = pricing.calculateExtraPassenger(null, 'car');
        return {
          dash: m.dash_fee,                     /* 13, whichever the vehicle */
          moto: { fee: m.fee, dash: m.dash_fee, driver: m.driver_fee,
                  msouwout: m.msouwout_fee, max_extra: m.max, active: m.configured },
          car:  { fee: c.fee, dash: c.dash_fee, driver: c.driver_fee,
                  msouwout: c.msouwout_fee, max_extra: c.max, active: c.configured },
          /* kept so an older copy of the portal page still reads something
             sensible rather than undefined */
          fee: m.fee, driver: m.driver_fee, msouwout: m.msouwout_fee
        };
      })(),
      /* What DASH is actually owed in total: the pots plus the shared-ride
         allocations. Returned ready-added so nobody has to do it in a meeting
         and get it wrong. */
      owed_total: t.collected + t.extra_dash,
      /* Per-ride, so the partner can check the arithmetic in one line. */
      per_ride: { pot: 25, rider: 13, driver: 12, dash: 20, msouwout: 5 },
      /* 🔑 Does the money add up? Returned rather than asserted, so a future
         drift shows on the partner's own screen instead of being discovered
         in a meeting. */
      reconciles: (riderPaid + driverPaid) === t.pot,
      /* Kept under its old name as well: the portal page in the wild may still
         be reading it. It was always the POT, never what the rider paid. */
      rider_paid: t.pot,
      owed: t.collected,                 /* nothing has been transferred yet */
      /* completed-but-never-paid, i.e. the test rides. Shown so nobody has to
         wonder why the portal and the ride list disagree. */
      rides_completed_unpaid: t.rides_all - t.rides,
      collected_if_unpaid_counted: t.collected_all,
      first_ride: t.first_ride, last_ride: t.last_ride,
      /* Kept as the headline count the tile has always shown, but it now
         means the same thing as the list underneath it. */
      incidents: incRows.length,
      emergencies: emergencies,
      monitoring: incRows.length - emergencies,
      incident_list: incRows,
      monthly: monthly.rows,
      recent: recent.rows,
      generated_at: new Date().toISOString()
    });
  } catch (err) {
    console.error('DASH summary error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* The record of what the simulated rides did. Admin only, and gated in
   middleware/adminOnly beside the money report. ⛔ It carries no money. */
router.get('/reports/test-log', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const rows = await pool.query(
      `SELECT * FROM test_ride_log ORDER BY archived_at DESC LIMIT $1`, [limit]);
    const summary = await pool.query(
      `SELECT final_status, COUNT(*)::int AS n
         FROM test_ride_log
        WHERE archived_at > NOW() - INTERVAL '30 days'
        GROUP BY 1 ORDER BY 2 DESC`);
    res.json({ count: rows.rows.length, last_30_days: summary.rows, rides: rows.rows });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/reports/money', async (req, res) => {
  try {
    /* The gate for this route is middleware/adminOnly, mounted app-wide before
       the routers. It accepts EITHER ADMIN_SECRET or the stored admin
       password; the check that used to live here knew only the first, which
       is the one nobody has. Removing it does not open the door - it stops the
       door refusing the person holding the key. */

    const to = req.query.to ? new Date(req.query.to) : new Date();
    const from = req.query.from ? new Date(req.query.from) : new Date(to.getTime() - 24 * 60 * 60 * 1000);

    // Completed rides in the window — the money that must settle.
    const completed = await pool.query(
      `SELECT
         COUNT(*)                                                   AS rides,
         COALESCE(SUM(price),0)                                     AS gross_fares,
         COALESCE(SUM(driver_earning - COALESCE(driver_dash_share,0)),0) AS driver_payouts,
         COALESCE(SUM(dash_fee),0)                                  AS dash_fund,
         COALESCE(SUM(platform_fee + COALESCE(msouwout_medical_fee,0)),0) AS msouwout_revenue,
         COALESCE(SUM(total_with_protection),0)                     AS rider_collected
       FROM ride_requests
       /* 🚨 The money report. A test ride here becomes a figure somebody
          reconciles a bank transfer against. See db/init.js. */
       WHERE status = 'completed' AND COALESCE(is_test,false) = false
         AND completed_at >= $1 AND completed_at <= $2`,
      [from.toISOString(), to.toISOString()]
    );

    // Cancellation fees in the window — paid to drivers, no DASH.
    const cancels = await pool.query(
      `SELECT COUNT(*) AS cancelled, COALESCE(SUM(COALESCE(cancel_fee,0)),0) AS cancel_fees
       FROM ride_requests
       WHERE status = 'cancelled' AND COALESCE(is_test,false) = false
         AND updated_at >= $1 AND updated_at <= $2`,
      [from.toISOString(), to.toISOString()]
    );

    // 7-day daily series for the trend view.
    const daily = await pool.query(
      `SELECT
         to_char(date_trunc('day', completed_at), 'YYYY-MM-DD') AS day,
         COUNT(*)                                               AS rides,
         COALESCE(SUM(driver_earning - COALESCE(driver_dash_share,0)),0) AS driver_payouts,
         COALESCE(SUM(dash_fee),0)                              AS dash_fund,
         COALESCE(SUM(platform_fee + COALESCE(msouwout_medical_fee,0)),0) AS msouwout_revenue
       FROM ride_requests
       WHERE status = 'completed' AND COALESCE(is_test,false) = false
         AND completed_at >= NOW() - INTERVAL '7 days'
       GROUP BY 1 ORDER BY 1 DESC`
    );

    const c = completed.rows[0];
    res.json({
      window: { from: from.toISOString(), to: to.toISOString(), hours: 24 },
      summary: {
        rides: parseInt(c.rides) || 0,
        gross_fares: Math.round(Number(c.gross_fares)),
        driver_payouts: Math.round(Number(c.driver_payouts)),   // due to drivers within 24h
        dash_fund: Math.round(Number(c.dash_fund)),             // due to DASH medical fund within 24h
        msouwout_revenue: Math.round(Number(c.msouwout_revenue)),
        rider_collected: Math.round(Number(c.rider_collected)),
        cancelled: parseInt(cancels.rows[0].cancelled) || 0,
        cancel_fees: Math.round(Number(cancels.rows[0].cancel_fees))
      },
      daily: daily.rows.map(d => ({
        day: d.day,
        rides: parseInt(d.rides) || 0,
        driver_payouts: Math.round(Number(d.driver_payouts)),
        dash_fund: Math.round(Number(d.dash_fund)),
        msouwout_revenue: Math.round(Number(d.msouwout_revenue))
      })),
      currency: 'HTG'
    });
  } catch (err) {
    console.error('Money report error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/rides/:id — Get ride details
// GET /api/rides/available — what a driver on duty should be seeing.
//
// ⚠️ Must stay ABOVE `GET /:id`, or Express reads "available" as a ride id.
//
// Only rides still searching, and only recent ones: an order from this morning is
// not something a driver should be offered at eight in the evening.
/* Every spelling either side of the wire has ever used for the same two
   things. Returns null for anything unrecognised, so an unknown value means
   "no filter" rather than "match nothing". */
function normVehicle(v) {
  const x = String(v || '').trim().toLowerCase();
  if (!x) return null;
  if (['moto', 'motorcycle', 'motocyclette', 'mototaxi', 'motto'].includes(x)) return 'moto';
  if (['car', 'machin', 'voiture', 'auto', 'automobile'].includes(x)) return 'car';
  return null;
}

/* GET /api/rides/categories - what the booking screen may offer RIGHT NOW.
   Premium only while an approved Premium driver is online; Blende shown as
   "coming soon / on reservation" until it is opened to the public. Counts
   only, never who. */
router.get('/categories', async (req, res) => {
  try {
    const cats = require('../services/categories');
    const cfg = await pricing.getPricingConfig();
    const on = await pool.query(
      `SELECT c AS cat, COUNT(*)::int AS n
         FROM drivers d, unnest(${cats.driverCatsSql('d')}) AS c
        WHERE d.status = 'approved' AND d.is_online = true AND d.last_seen_at > NOW() - INTERVAL '5 minutes'
          AND COALESCE(d.is_test_account, false) = false
        GROUP BY c`);
    const online = {}; on.rows.forEach(r => { online[r.cat] = r.n; });
    const list = cats.CATEGORIES.map(c => {
      const open = c === 'blende' ? !!Number(cfg.category_blende_public) : c === 'premium' ? !!Number(cfg.category_premium_enabled) : true;
      const bookable = open && (c === 'moto' || c === 'car' || (online[c] || 0) > 0);
      return { key: c, label: cats.LABELS[c], min_fare: Math.round(Number(cfg['minimum_fare_' + c]) || 0),
               ac: c !== 'moto', bookable,
               status: bookable ? 'available' : (!open && c === 'blende' ? 'coming_soon' : 'no_driver') };
    });
    res.json({ categories: list });
  } catch (e) { console.error('categories', e.message); res.status(500).json({ error: 'Erè sèvè' }); }
});

router.get('/available', async (req, res) => {
  try {
    /* a free-tier instance can sleep through the minute timer: the drivers' own board check releases what is due */
    await dispatch.releaseScheduled().catch((e) => console.error('[SCHEDULE] release on board read failed:', e.message));
    /* A RIDE is 'moto' or 'car'. A DRIVER is 'motorcycle' or 'car' - the two
       halves of the system have always spelled it differently. The old check
       was `=== 'moto'`, so a driver app sending its own vehicle_type of
       "motorcycle" matched neither arm and the filter silently switched itself
       off: the moto driver got car rides and nothing looked broken. Normalise
       instead of trusting the spelling. */
    const rideType = normVehicle(req.query.ride_type);
    /* 🚨 28 Sep - THE OTHER HALF OF THE WILKENDY FAULT. This used to hide any
       ride older than the window the app asked for (the driver app asks for
       120 minutes), while leaving it 'searching' in the database for ever. His
       booking became invisible to every driver at 19:54 and stayed open until
       I closed it by hand.

       The time filter is gone. 'searching' now genuinely means live, because
       services/dispatch.js ENDS the ones nobody accepted instead of letting
       them rot. A ride is either on the board or it is closed - never both,
       never neither. `minutes` is still accepted so an older driver app does
       not break, but it can only NARROW the board, never hide a live ride from
       everybody. */
    const askedMinutes = parseInt(req.query.minutes, 10);
    const params = [];
    let where = `WHERE r.status = 'searching'`;

    /* ⛔ A demo account never SEES a real passenger either. Accepting is already
       refused, but this board carries her name, her telephone number and the
       street she is standing on - so the reviewer's account is shown an empty
       board rather than a list of real people. He still signs in, still has his
       completed demo history, and the app still reviews. */
    /* ═══ 🚨 THE BOARD IS NOW SYMMETRICAL, AND IT WAS NOT BEFORE ═══════════
       The rule above was one-directional: a demo account saw an empty board.
       The other half was missing, and it matters now that test rides exist -
       a REAL driver would have seen my phantom rides sitting on his board,
       with a fare on them, and could have accepted one. Same class of mistake
       as the push notification in services/driverAlerts.js.

       So: a test account sees test rides and nothing else; a real driver sees
       real rides and nothing else. Jeffery's rule from 28 Sep - "do not allow
       +509 0000 0000 to receive or accept real customer rides" - is kept
       exactly; a demo account still never meets a real passenger. It simply
       has something to do now, which is what makes testing without Jennifer
       possible. */
    let boardIsTest = false;
    if (req.query.driver_id && /^[0-9a-f-]{36}$/i.test(String(req.query.driver_id))) {
      const who = await pool.query(`SELECT is_test_account, preferred_service, ${require('../services/oavctWatch').heldSql('drivers')} AS oavct_held
                                      FROM drivers WHERE id = $1`, [req.query.driver_id]);
      boardIsTest = !!(who.rows.length && who.rows[0].is_test_account);
      /* LIVREZON only: no passengers on his board (accepting is refused anyway) */
      if (who.rows.length && who.rows[0].preferred_service === 'delivery') where += ' AND false';
      /* 5 Nov 2026: OAVCT expired = no new ride on his board (services/oavctWatch.js) */
      else if (who.rows.length && who.rows[0].oavct_held) where += ' AND false';
      /* 5 Nov 2026: holding a MyPlopPlop job (parcel / shop delivery) = an empty board. A lock whose job
         MyPlopPlop says is over is cleared; if MyPlopPlop cannot be asked, the board stays empty. */
      else if (who.rows.length && (await require('../services/jobLock').heal(req.query.driver_id, { cached: true })) !== 'free') where += ' AND false';
    }
    params.push(boardIsTest);
    where += ` AND COALESCE(r.is_test,false) = $${params.length}`;
    /* Dec 2026: a driver sees only the categories he is APPROVED for - a
       Premium ride is not on an ordinary car's board (accepting is refused too). */
    if (req.query.driver_id && /^[0-9a-f-]{36}$/i.test(String(req.query.driver_id))) {
      const cats = require('../services/categories');
      params.push(req.query.driver_id);
      where += ` AND EXISTS (SELECT 1 FROM drivers dc WHERE dc.id = $${params.length} AND ${cats.rideCatSql('r')}::text = ANY(${cats.driverCatsSql('dc')}))`;
    }
    if (Number.isFinite(askedMinutes) && askedMinutes > 0 && askedMinutes < 60) {
      where += ` AND r.created_at > NOW() - INTERVAL '${Math.floor(askedMinutes)} minutes'`;
    }
    if (rideType) {
      params.push(rideType);
      where += ` AND r.ride_type = $${params.length}`;
    }
    /* Nearest first, when we know where the driver is.
     *
     * The driver app sends lat/lng now, so it can ask for the board sorted by
     * how far each pickup is from him. Straight-line distance, not road
     * distance: it is one arithmetic expression, it needs no third party, and
     * for choosing between "two streets away" and "across the city" it is
     * right often enough. Road distance would be better and is not worth an API
     * bill per poll per driver.
     *
     * ⛔ A ride with no pickup coordinates is NOT dropped. Plenty of orders are
     * placed by typing an address that never geocoded, and hiding those from
     * every driver would quietly lose real fares. They sort last.
     *
     * 6371 is the earth's radius in km; the cos() term is there because a
     * degree of longitude narrows as you leave the equator. */
    let order = 'r.created_at DESC';
    const dLat = parseFloat(req.query.lat), dLng = parseFloat(req.query.lng);
    let distSelect = 'NULL::float AS km_away';
    if (Number.isFinite(dLat) && Number.isFinite(dLng) &&
        Math.abs(dLat) <= 90 && Math.abs(dLng) <= 180 && (dLat !== 0 || dLng !== 0)) {
      params.push(dLat); const pLat = params.length;
      params.push(dLng); const pLng = params.length;
      distSelect = `CASE WHEN r.pickup_lat IS NULL OR r.pickup_lng IS NULL THEN NULL ELSE
          6371 * 2 * asin(sqrt(
            power(sin(radians(r.pickup_lat - $${pLat}) / 2), 2) +
            cos(radians($${pLat})) * cos(radians(r.pickup_lat)) *
            power(sin(radians(r.pickup_lng - $${pLng}) / 2), 2)
          )) END AS km_away`;
      /* NULLS LAST so a ride we cannot place still reaches every driver,
         underneath the ones we can. */
      order = 'km_away ASC NULLS LAST, r.created_at DESC';
    }

    const result = await pool.query(
      /* 3 Dec 2026: the open board is readable without a login - no passenger phone and no tracking code on it
         (the driver gets the phone once HE has accepted, from /driver/:id/active). */
      `SELECT r.id, r.customer_name,
              r.pickup_address, r.dropoff_address, r.pickup_lat, r.pickup_lng,
              r.dropoff_lat, r.dropoff_lng, r.ride_type, r.ride_category, r.ac_requested, r.distance_km, r.duration_min,
              r.price, r.driver_earning, r.total_with_protection, r.payment_method,
              r.created_at,
              ${distSelect}
       FROM ride_requests r ${where}
       ORDER BY ${order} LIMIT 20`,
      params
    );
    res.json({ rides: result.rows, total: result.rows.length, sorted_by: order.startsWith('km') ? 'distance' : 'time' });
  } catch (err) {
    console.error('Available rides error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/rides/driver/:driverId/active — the ride this driver is on right now.
// The dashboard used to learn about rides only at login, so a ride accepted after
// login stayed invisible until the driver signed out and back in.
router.get('/driver/:driverId/active', async (req, res) => {
  try {
    // The demo account's id is the word "demo", not a uuid. Postgres answers a bad
    // cast with an error, which reached the driver's phone as "Erè sèvè" — a server
    // fault for what is simply an account with no rides.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.driverId)) {
      return res.json({ ride: null });
    }
    const result = await pool.query(
      `SELECT r.*, d.full_name as driver_name, d.phone as driver_phone, d.license_plate
       FROM ride_requests r LEFT JOIN drivers d ON r.driver_id = d.id
       /* 🚨 22 Sep: MW-KRPWCO9 was accepted, arrived and STARTED, then a safety
          alert flipped its status to 'monitoring' (routes/safety.js). That
          overwrite is GONE - safety has its own column - so the two real
          in-flight states are the only ones needed here. This
          query did not list that status, so the endpoint returned {ride:null}
          and the ride became invisible to its own driver - it could not be
          completed and could not be paid. A safety alert must never take the
          ride off the driver's screen; that is when he needs it most. */
       WHERE r.driver_id = $1 AND r.status IN ('accepted','in_progress')
       ORDER BY r.updated_at DESC LIMIT 1`,
      [req.params.driverId]
    );
    const activeRow = result.rows[0] || null;
    if (activeRow) { delete activeRow.ride_pin; delete activeRow.owner_token; }   // 3 Dec 2026: the driver must ask the passenger for the PIN
    res.json({ ride: activeRow });
  } catch (err) {
    console.error('Driver active ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* 🚨🚨 24 Sep — "Confirm that public tracking links cannot expose passenger
   information or security PINs."
   They could. This route returns r.* — 48 columns, including customer_phone,
   driver_phone and ride_pin — and it ACCEPTED A TRACKING CODE. A tracking code
   is printed in a link the passenger is expected to forward to her family, so
   anybody holding that link could read her number and the PIN she uses to
   prove she is getting into the right car.
   It now answers ONLY to the ride's UUID, which is never shared: the passenger
   app has it from the moment she orders, and nobody else ever sees it. Anyone
   with a tracking code goes to /:id/track, whose payload is curated.
   Checked before changing it: msouwout-site/index.html is the only caller and
   it passes rideData.id, a UUID. */
router.get('/:id', async (req, res) => {
  try {
    const param = req.params.id;
    const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(param);
    if (!isUUID) {
      return res.status(404).json({
        error: 'Kous pa jwenn',
        hint: 'A tracking code cannot read the full ride. Use /api/rides/:code/track.'
      });
    }
    const result = await pool.query(
      `SELECT r.*, d.full_name as driver_name, d.phone as driver_phone,
              d.vehicle_type, d.license_plate, d.photo_url as driver_photo
       FROM ride_requests r
       LEFT JOIN drivers d ON r.driver_id = d.id
       WHERE r.id = $1`,
      [param]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Kous pa jwenn' });
    }
    /* She already has her PIN from the moment she ordered - the ordering page
       stores it. Not repeating it here keeps it out of one more response. */
    const row = { ...result.rows[0] };
    delete row.ride_pin;
    /* 18 Oct 2026: the driver's score, shown to her once he has accepted. */
    if (row.driver_id) {
      try { const sc = await ratings.driverScore(row.driver_id);
            row.driver_rating_avg = sc.avg; row.driver_rating_count = sc.count; } catch (e) {}
    }
    res.json(row);
  } catch (err) {
    console.error('Get ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/rides — List rides (admin)
router.get('/', async (req, res) => {
  try {
    const { status, limit } = req.query;
    let query = 'SELECT r.*, d.full_name as driver_name FROM ride_requests r LEFT JOIN drivers d ON r.driver_id = d.id';
    const params = [];
    if (status) {
      params.push(status);
      query += ' WHERE r.status = $1';
    }
    query += ' ORDER BY r.created_at DESC';
    if (limit) {
      params.push(parseInt(limit));
      query += ` LIMIT $${params.length}`;
    }
    const result = await pool.query(query, params);
    res.json({ rides: result.rows, total: result.rows.length });
  } catch (err) {
    console.error('List rides error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* 5 Nov 2026 - MyPlopPlop's SERVER asks (INTERNAL_SERVICE_KEY): which of these drivers are on an
   unfinished passenger ride? Read-only. Used so a driver on a ride is not offered a delivery. */
router.post('/internal/busy', (req, res, next) => {
  const crypto = require('crypto');
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(503).json({ error: 'link_not_configured' });
  const a = Buffer.from(String(req.get('x-internal-key') || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}, async (req, res) => {
  try {
    const ids = (Array.isArray(req.body && req.body.driver_ids) ? req.body.driver_ids : [])
      .map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 50);
    if (!ids.length) return res.json({ busy: [] });
    const r = await pool.query(
      `SELECT DISTINCT driver_id::text AS id FROM ride_requests
        WHERE driver_id = ANY($1::uuid[]) AND status IN ('accepted','in_progress')`, [ids]);
    /* 5 Nov 2026: OAVCT expired = not available for a new delivery either */
    /* OAVCT expired, or the Apple review/test account (never a real package) = not available for a delivery */
    const h = await pool.query(`SELECT id::text AS id FROM drivers d WHERE id = ANY($1::uuid[])
        AND (${require('../services/oavctWatch').heldSql('d')} OR COALESCE(d.is_test_account, false))`, [ids]);
    res.json({ busy: r.rows.map((x) => x.id), held: h.rows.map((x) => x.id) });
  } catch (e) {
    console.error('internal busy error:', e.message);
    res.status(500).json({ error: 'server' });
  }
});

/* 5 Nov 2026 - MyPlopPlop's SERVER takes / gives back the one-job lock (services/jobLock.js).
   POST /internal/lock   {driver_id, job_id} -> 200 {ok:true} | 409 {ok:false, reason:'on_ride'|'other_job'} | 404
   POST /internal/unlock {driver_id, job_id} -> 200 {released} */
function internalOnly(req, res, next) {
  const crypto = require('crypto');
  const expected = process.env.INTERNAL_SERVICE_KEY;
  if (!expected) return res.status(503).json({ error: 'link_not_configured' });
  const a = Buffer.from(String(req.get('x-internal-key') || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  next();
}
/* 6 Nov 2026 (Koli option A, Jeffery: "provided the driver remains within our approved operating areas"): the APPROVED
   operating areas are the active GREEN zones - the same zones table validateTrip uses - with their hours. One copy per
   polygon (the seed rows repeat). Read-only, internal key only: MyPlopPlop's wider package search. */
router.get('/internal/operating-areas', internalOnly, async (req, res) => {
  try {
    const r = await pool.query("SELECT name, service_rule, active_from, active_until, active_days, geometry FROM zones WHERE is_active = true AND zone_type = 'green'");
    const seen = new Set(), areas = [];
    for (const z of r.rows) {
      const g = typeof z.geometry === 'string' ? JSON.parse(z.geometry) : z.geometry;
      const k = JSON.stringify(g);
      if (!g || seen.has(k)) continue;
      seen.add(k);
      areas.push({ name: z.name, service: z.service_rule, from: z.active_from || null, until: z.active_until || null, days: z.active_days || null, polygon: g });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ areas });
  } catch (e) {
    console.error('operating-areas error:', e.message);
    res.status(500).json({ error: 'server' });
  }
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.post('/internal/lock', internalOnly, async (req, res) => {
  try {
    const id = String((req.body && req.body.driver_id) || '');
    if (!UUID_RE.test(id)) return res.status(404).json({ ok: false, reason: 'not_found' });
    const out = await require('../services/jobLock').acquire(id, String((req.body && req.body.job_id) || ''), 'mpp');
    res.status(out.ok ? 200 : (out.reason === 'not_found' ? 404 : (out.reason === 'bad_job' ? 400 : 409))).json(out);
  } catch (e) {
    console.error('internal lock error:', e.message);
    res.status(500).json({ ok: false, reason: 'server' });
  }
});
router.post('/internal/unlock', internalOnly, async (req, res) => {
  try {
    const id = String((req.body && req.body.driver_id) || '');
    if (!UUID_RE.test(id)) return res.json({ released: 0 });
    res.json({ released: await require('../services/jobLock').release(id, String((req.body && req.body.job_id) || '')) });
  } catch (e) {
    console.error('internal unlock error:', e.message);
    res.status(500).json({ error: 'server' });
  }
});

// PATCH /api/rides/:id/accept — Driver accepts ride
router.patch('/:id/accept', async (req, res) => {
  try {
    const { driver_id } = req.body;
    if (!driver_id) {
      return res.status(400).json({ error: 'driver_id obligatwa' });
    }
    // Say "this account cannot take rides" rather than letting a bad uuid become a
    // 500 the driver reads as the whole system being down.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(driver_id)) {
      return res.status(404).json({ error: 'Chofè pa jwenn oswa pa apwouve' });
    }

    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (ride.rows[0].status !== 'searching') {
      return res.status(400).json({ error: 'Kous sa deja pran' });
    }

    const driver = await pool.query('SELECT * FROM drivers WHERE id = $1 AND status = $2', [driver_id, 'approved']);
    if (driver.rows.length === 0) return res.status(404).json({ error: 'Chofè pa jwenn oswa pa apwouve' });
    /* 1 Nov 2026, Jeffery: one approval activates the services the driver
       registered for - KOUS, LIVREZON or TOUDE. LIVREZON only = no passengers. */
    if (driver.rows[0].preferred_service === 'delivery') {
      return res.status(403).json({ error: 'Ou apwouve pou LIVREZON sèlman, pa pou kous moun.' });
    }
    /* Dec 2026 - Jeffery: "the server must prevent drivers from accepting
       bookings outside their approved category". Decided HERE, at the moment
       of accepting, whatever the board showed. */
    {
      const cats = require('../services/categories');
      if (!cats.mayDrive(driver.rows[0], ride.rows[0])) {
        const want = cats.rideCategory(ride.rows[0]);
        console.warn('[DISPATCH] refused: ' + driver.rows[0].phone + ' (' + cats.driverCategories(driver.rows[0]).join('/') + ') tried to accept ' + want + ' ride ' + ride.rows[0].tracking_code);
        return res.status(403).json({ error: 'Kous sa a se pou ' + cats.LABELS[want] + '. Ou pa apwouve pou kategori sa a.', code: 'category_not_approved', category: want });
      }
    }

    /* 🚨 28 Sep, Jeffery: "Do not allow +509 0000 0000 to receive or accept real
       customer rides." The account exists because Apple rejected 1.0(7) when a
       reviewer could not sign in, so it cannot simply be switched off - but a
       real passenger must never be handed to it. Refused HERE, at the moment of
       accepting, rather than only hidden from the board: hiding is a display
       decision and this is a rule. */
    /* 🚨 Matched, not blanket. A demo account may take a TEST ride - that is
       how the whole journey gets exercised without a second human - and must
       still never take a real one. The reverse is now refused too: a real
       driver cannot be handed one of my phantom rides. */
    const rideIsATest = !!ride.rows[0].is_test;
    if (!!driver.rows[0].is_test_account !== rideIsATest) {
      console.warn('[DISPATCH] refused: ' +
        (driver.rows[0].is_test_account ? 'test account ' : 'real driver ') +
        driver.rows[0].phone + ' tried to accept ' +
        (rideIsATest ? 'a TEST ride ' : 'a real ride ') + ride.rows[0].tracking_code);
      return res.status(403).json({
        error: driver.rows[0].is_test_account
          ? 'Kont demo a pa ka pran yon kous reyèl.'
          : 'Kous sa a se yon kous tès.',
        code: 'test_account' });
    }

    /* 5 Nov 2026, Jeffery: OAVCT expired = no NEW ride. Only accepting is refused; a ride he already has
       goes on to the end (start / complete are not checked). */
    if (await require('../services/oavctWatch').isHeld(driver_id)) {
      return res.status(403).json({ error: 'OAVCT ou ekspire. Ou pa ka pran nouvo kous jiskaske nouvo OAVCT ou verifye.', code: 'oavct_expired' });
    }
    /* 5 Nov 2026: holding a MyPlopPlop job = no passenger ride (services/jobLock.js). Fail-closed: a lock
       MyPlopPlop cannot confirm as finished still refuses. */
    const lockState = await require('../services/jobLock').heal(driver_id);
    if (lockState === 'busy') {
      return res.status(409).json({ error: 'Ou gen yon livrezon ki poko fini. Fini l anvan ou pran yon kous.', code: 'driver_busy' });
    }
    if (lockState === 'unverified') {
      return res.status(409).json({ error: 'Nou pa ka verifye si livrezon ou an fini. Eseye ankò nan kèk segonn.', code: 'busy_unverified' });
    }

    // With ten drivers watching the same board, two can tap Accept in the same
    // second — and the SELECT above would say "searching" to both. The status is
    // re-checked inside the UPDATE itself, so exactly one row can change hands.
    //
    // The NOT EXISTS is the other half of it. Nothing hands a particular ride to a
    // particular driver: every searching ride is on every board. So when two
    // passengers order at the same moment, both requests sit in front of the same
    // driver and he can take both — and his phone only ever shows one of them.
    // The second passenger would be told a driver is coming who does not know she
    // exists. One unfinished ride per driver, decided by the database so two taps
    // in the same second cannot both slip through.
    /* The driver row is taken FOR UPDATE first, as services/jobLock.js acquire() does: a MyPlopPlop lock and
       this claim in the same instant are serialized, and the claim re-checks the lock table. */
    let claim, lockedNow = false;
    const tx = await pool.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT id FROM drivers WHERE id = $1 FOR UPDATE', [driver_id]);
      lockedNow = (await tx.query('SELECT 1 FROM driver_job_locks WHERE driver_id = $1', [driver_id])).rows.length > 0;
      claim = lockedNow ? { rowCount: 0 } : await tx.query(
        `UPDATE ride_requests SET driver_id = $1, status = 'accepted', accepted_at = NOW(), updated_at = NOW()
          WHERE id = $2 AND status = 'searching'
            AND NOT EXISTS (
              SELECT 1 FROM ride_requests busy
               WHERE busy.driver_id = $1 AND busy.status IN ('accepted','in_progress')
            )`,
        [driver_id, req.params.id]
      );
      await tx.query('COMMIT');
    } catch (e) {
      await tx.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { tx.release(); }
    if (lockedNow) {
      return res.status(409).json({ error: 'Ou gen yon livrezon ki poko fini. Fini l anvan ou pran yon kous.', code: 'driver_busy' });
    }
    if (claim.rowCount === 0) {
      // Refused for one of two very different reasons. Telling him "already taken"
      // when the truth is "you have not finished your own ride" sends him hunting
      // for a bug that is not there.
      const held = await pool.query(
        `SELECT tracking_code FROM ride_requests
          WHERE driver_id = $1 AND status IN ('accepted','in_progress') LIMIT 1`,
        [driver_id]
      );
      if (held.rows.length > 0) {
        return res.status(409).json({
          error: 'Ou gen yon kous ki poko fini. Fini l anvan ou pran yon lòt.',
          active_ride: held.rows[0].tracking_code
        });
      }
      return res.status(400).json({ error: 'Kous sa deja pran' });
    }

    res.json({
      status: 'accepted',
      ride_id: req.params.id,
      driver: { id: driver.rows[0].id, name: driver.rows[0].full_name, phone: driver.rows[0].phone, vehicle_type: driver.rows[0].vehicle_type, license_plate: driver.rows[0].license_plate },
      message: 'Chofè aksepte kous la!'
    });
  } catch (err) {
    console.error('Accept ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// PATCH /api/rides/:id/reject — Driver rejects ride
router.patch('/:id/reject', async (req, res) => {
  try {
    const { driver_id, reason } = req.body;
    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });

    res.json({ status: 'searching', message: 'Ap chèche lòt chofè...' });
  } catch (err) {
    console.error('Reject ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// PATCH /api/rides/:id/start — Driver starts ride (PIN required)
/* PATCH /api/rides/:id/arrived — the driver says he is outside.
 *
 * His question: "How can we let the customer know when the driver arrived
 * without having to call?" The passenger's page is already open and already
 * polling every ten seconds once a ride is accepted, so nothing needs to be
 * pushed anywhere - the driver only needs somewhere to say it.
 *
 * Deliberately a timestamp and not a new status. searching -> accepted ->
 * in_progress -> completed is switched on in several places; a fifth value
 * would change all of them. arrived_at only adds.
 *
 * Idempotent: a driver who taps twice does not move the time. The passenger
 * would see the "he is outside" alert fire again for no reason, and on a
 * ride that is already under way it would be simply wrong.
 */
router.patch('/:id/arrived', async (req, res) => {
  try {
    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (ride.rows[0].status !== 'accepted') {
      return res.status(400).json({ error: 'Kous la dwe aksepte anvan' });
    }
    /* Only the driver who took the ride may mark it. Sent by the driver app;
       checked here because the endpoint is reachable by anybody. */
    const { driver_id } = req.body || {};
    if (driver_id && ride.rows[0].driver_id && driver_id !== ride.rows[0].driver_id) {
      return res.status(403).json({ error: 'Se pa kous ou' });
    }
    if (ride.rows[0].arrived_at) {
      return res.json({ arrived_at: ride.rows[0].arrived_at, already: true });
    }
    const out = await pool.query(
      `UPDATE ride_requests SET arrived_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'accepted' AND arrived_at IS NULL
       RETURNING arrived_at`,
      [req.params.id]
    );
    if (!out.rows.length) {
      return res.status(409).json({ error: 'Kous la chanje' });
    }
    res.json({ arrived_at: out.rows[0].arrived_at, message: 'Pasaje a avize' });
  } catch (err) {
    console.error('Arrived error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.patch('/:id/start', async (req, res) => {
  try {
    const { pin } = req.body;
    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (ride.rows[0].status !== 'accepted') return res.status(400).json({ error: 'Kous dwe aksepte avan kòmanse' });

    /* 🚨 24 Sep, Jeffery's final structure, point 1: "The driver must receive
       server-confirmed payment before starting."
       Nothing enforced that. The driver could take a passenger who had not
       paid, and only discover it afterwards - by which time the ride is done
       and the only way to collect is to chase her.
       SERVER-confirmed means this column, which is written when the gateway
       itself says the money arrived. Not what the phone believes. */
    if (String(ride.rows[0].payment_status || '').toLowerCase() !== 'paid') {
      return res.status(402).json({
        error: 'Pasaje a poko peye. Tann konfimasyon peman an avan ou kòmanse kous la.',
        payment_required: true,
        payment_status: ride.rows[0].payment_status || 'unpaid'
      });
    }

    if (ride.rows[0].ride_pin && pin !== ride.rows[0].ride_pin) {
      return res.status(403).json({ error: 'PIN pa kòrèk. Mande pasaje a pou PIN nan.', pin_required: true });
    }

    const started = await pool.query(
      `UPDATE ride_requests SET status = 'in_progress', started_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'accepted' RETURNING id`,
      [req.params.id]
    );
    if (!started.rows.length) return res.status(409).json({ error: 'Kous la chanje (petèt li te anile). Rafrechi paj la.' });
    res.json({ status: 'in_progress', message: 'PIN verifye! Kous kòmanse!' });
  } catch (err) {
    console.error('Start ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// PATCH /api/rides/:id/complete — Driver completes ride
router.patch('/:id/complete', async (req, res) => {
  try {
    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (ride.rows[0].status !== 'in_progress') return res.status(400).json({ error: 'Kous dwe an kou avan fini' });

    await pool.query(
      `UPDATE ride_requests SET status = 'completed', completed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [req.params.id]
    );

    const r = ride.rows[0];
    const driverDash = Number(r.driver_dash_share) || 0;
    const driverNet = Math.round((Number(r.driver_earning) || 0) - driverDash);        // 80% fare − 12.50
    const msouwoutRevenue = (Number(r.platform_fee) || 0) + (Number(r.msouwout_medical_fee) || 0); // 20% fare + 5

    /* 🚨 Write who is owed what, now that the ride is finished. This used to be
       computed for the response below and thrown away, which is why nothing
       could ever answer "what does this driver have coming?"
       Deliberately not awaited into the response path's success: a ledger
       problem must never stop a driver marking his ride complete. It is safe
       to run late or twice - (ride_id, recipient_type) is unique. */
    earnings.recordForRide(req.params.id)
      .catch(e => console.error('[EARNINGS] could not record for ride', r.tracking_code, e.message));

    res.json({
      status: 'completed',
      price: r.price,
      platform_fee: r.platform_fee,
      driver_earning: r.driver_earning,
      // 3-way split, recorded on every completed ride
      driver_net: driverNet,          // paid to driver
      dash_fund: r.dash_fee,          // 20 → DASH medical fund
      msouwout_revenue: msouwoutRevenue, // 20% fare + 5
      message: 'Kous fini! Mèsi.'
    });
  } catch (err) {
    console.error('Complete ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// PATCH /api/rides/:id/cancel — Cancel ride
//
// Cancellation policy (confirmed with Jeffery 2026-07-18):
//   • Rider cancels before a driver accepts → FREE, no charge, no DASH.
//   • Rider cancels within the grace window after accept → FREE.
//   • Rider cancels after the grace window / once the driver is on the way →
//       cancel fee (default 50 HTG) charged to the rider, paid to the driver. No DASH.
//   • Driver cancels → rider pays nothing, no DASH (repeat driver cancels are flagged).
//   • DASH's 25 HTG is only ever charged on COMPLETED rides, never a cancellation.
router.patch('/:id/cancel', async (req, res) => {
  try {
    const { reason } = req.body;
    const cancelledBy = (req.body.cancelled_by || 'rider').toLowerCase() === 'driver' ? 'driver' : 'rider';
    const ride = await pool.query('SELECT * FROM ride_requests WHERE id = $1', [req.params.id]);
    if (ride.rows.length === 0) return res.status(404).json({ error: 'Kous pa jwenn' });
    const r = ride.rows[0];
    if (['completed', 'cancelled'].includes(r.status)) {
      return res.status(400).json({ error: 'Pa ka anile kous sa' });
    }

    /* 🛑 16 Oct 2026 - Jeffery's cancellation policy:
         "Passengers may cancel before the ride starts without a cancellation
          fee. Once a ride has started, passengers cannot cancel through the
          normal cancellation process. Passengers must still have access to an
          emergency or report-problem option. An administrator can terminate an
          active ride and review any refund request."
       Until today a passenger could cancel in the middle of the trip and be
       owed the WHOLE fare back while the driver got nothing for the distance
       already driven. A started ride now only ends three ways: the driver
       completes it, an administrator ends it (POST /:id/admin-end), or the
       sweeper flags it as stuck. The DRIVER cannot drop it either: putting a
       ride with the passenger already in the car back on the board strands her
       mid-trip. Both are sent to "report a problem", which a person reviews.
       'started' = a start time exists, whatever the status says - a legacy
       safety alert once wrote 'emergency' into status. */
    if (r.started_at || ['in_progress', 'emergency', 'monitoring'].includes(r.status)) {
      return res.status(409).json({
        error: cancelledBy === 'rider'
          ? 'Kous la deja kòmanse, ou pa ka anile l. Si gen yon pwoblèm, peze "Siyale yon pwoblèm" oswa SOS - ekip MsouWout ap egzamine l.'
          : 'Kous la deja kòmanse, ou pa ka anile l. Peze "Siyale yon pwoblèm" - yon administratè ap fini kous la.',
        ride_started: true,
        report_problem: true
      });
    }

    /* 🚨 24 Sep — REASSIGNMENT. Jeffery: "If a driver cancels a prepaid ride,
       keep the payment attached to the booking and search for another verified
       driver. The passenger must not pay twice."
       So a DRIVER walking away from a ride the passenger has already paid for
       does not cancel the booking - it goes back on the board. The payment row
       is untouched, payment_status stays 'paid', and nothing is owed back
       because nothing is being given back. The passenger keeps her tracking
       code, her PIN and her place.
       Her own cancel is unaffected: she can still cancel and then the refund is
       recorded as before. */
    if (cancelledBy === 'driver' &&
        String(r.payment_status || '').toLowerCase() === 'paid' &&
        r.status === 'accepted') {
      await pool.query(
        `UPDATE ride_requests
            SET status = 'searching', driver_id = NULL, accepted_at = NULL,
                arrived_at = NULL, started_at = NULL,
                reassigned_count = COALESCE(reassigned_count, 0) + 1,
                cancel_reason = $2, updated_at = NOW()
          WHERE id = $1`,
        [req.params.id,
         `driver released a paid ride: ${reason || 'no reason given'}`]);
      console.warn(`[REASSIGN] ride ${r.tracking_code} — driver left a PAID ride; ` +
                   `back to searching, payment kept`);
      return res.json({
        status: 'searching',
        reassigned: true,
        cancel_fee: 0,
        payment_kept: true,
        message: 'Chofè a pa ka fè kous la. N ap chèche yon lòt chofè pou ou — ou pa bezwen peye ankò.'
      });
    }

    /* 16 Oct 2026: "Passengers may cancel before the ride starts without a
       cancellation fee." Everything that reaches this line has NOT started (the
       guard above), so the fee is always zero. The old grace-window fee
       (cancel_fee in the pricing table) is no longer applied to anyone. */
    const cancelFee = 0;

    /* 🛑 A ride that was ALREADY PAID for.
       Until 23 Sep a passenger could only pay once the ride had finished, so
       this could not arise. Payment now opens the moment a driver accepts, and
       the first real ride to use it was cancelled eight minutes after paying:
       368 HTG taken, 50 HTG legitimately kept, 318 HTG owed back - and not one
       line in this codebase could send it.
       The refund itself needs the gateway to support one. Recording the debt
       does not, and must not wait for it: money owed that lives only in
       somebody's memory is money that gets lost. */
    const alreadyPaid = String(r.payment_status || '').toLowerCase() === 'paid';
    const paidAmount = Number(r.total_with_protection) > 0
      ? Number(r.total_with_protection)
      : Number(r.price || 0);
    const refundDue = alreadyPaid ? Math.max(0, Math.round(paidAmount - cancelFee)) : 0;

    /* Conditional: a driver pressing "start" in the same second must win, or
       a started ride could still be cancelled by a request that read it a
       moment earlier. */
    const done = await pool.query(
      `UPDATE ride_requests
         SET status = 'cancelled', cancel_reason = $1, cancelled_by = $2,
             cancel_fee = $3,
             refund_due = $5,
             refund_status = CASE WHEN $5 > 0 THEN 'owed' ELSE refund_status END,
             updated_at = NOW()
       WHERE id = $4 AND started_at IS NULL
         AND status NOT IN ('completed', 'cancelled', 'in_progress', 'emergency', 'monitoring')
       RETURNING id`,
      [reason || null, cancelledBy, cancelFee, req.params.id, refundDue]
    );
    if (!done.rows.length) {
      return res.status(409).json({ error: 'Kous la chanje. Rafrechi paj la.', ride_changed: true });
    }

    /* 🚨 28 Sep: "She cancelled it but i never received a text."
       Until now alertNewRide was the ONLY notification in the whole system -
       a driver was told when work ARRIVED and never when it went away, so he
       could be riding to a passenger who cancelled ten minutes earlier.
       ⛔ Not awaited: a slow push service must never slow down a cancellation,
       and a broken one must never fail it. */
    if (r.driver_id && cancelledBy === 'rider') {
      alerts.alertRideGone(r.driver_id, r, 'cancelled_by_rider')
        .catch(e => console.error('[ALERTS] cancel notice failed (ride still cancelled):', e.message));
    }

    if (refundDue > 0) {
      /* Loud on purpose. Nobody is watching a database column during a launch. */
      console.warn(`[REFUND OWED] ride ${r.tracking_code} — paid ${paidAmount} HTG, ` +
                   `fee ${cancelFee} HTG, OWED ${refundDue} HTG to ` +
                   `${r.customer_phone || 'unknown number'}`);
    }

    res.json({
      status: 'cancelled',
      cancelled_by: cancelledBy,
      cancel_fee: cancelFee,               // 0 = free; else charged to rider, paid to driver
      dash_charged: false,                 // DASH is never charged on a cancellation
      was_paid: alreadyPaid,
      amount_paid: alreadyPaid ? Math.round(paidAmount) : 0,
      refund_due: refundDue,               // still owed - NOTHING sends it automatically
      message: cancelFee > 0
        ? `Kous anile. Frè anilasyon: ${cancelFee} HTG (pou chofè a).`
        : 'Kous anile. Pa gen frè.',
      refund_message: refundDue > 0
        ? `Ou te peye ${Math.round(paidAmount)} HTG. Nou dwe remèt ou ${refundDue} HTG. ` +
          `Ekip MsouWout ap voye l sou kont MonCash ou.`
        : undefined
    });
  } catch (err) {
    console.error('Cancel ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* 5 Nov 2026 (Jennifer: "Mpa wè kote sou plateforme lan poum wè pati ranbousman an"): passenger-ride refunds had a
   server route but NO screen. Her console (HaitiBiznis, console code) reads and settles them through these two
   internal doors (INTERNAL_SERVICE_KEY), with the same rules as PATCH /:id/refund below: a transfer reference is
   required, never more than is owed, recorded once, the reason it was owed is kept. Test rides are never listed. */
router.get('/internal/refunds', internalOnly, async (req, res) => {
  try {
    const st = ['owed', 'refunded', 'all'].includes(req.query.status) ? req.query.status : 'owed';
    const r = await pool.query(
      `SELECT r.id, r.tracking_code, r.customer_name, r.customer_phone, r.refund_due, r.refund_status, r.refund_note,
              r.refunded_at, r.updated_at, r.status, r.payment_method, r.pickup_address, r.dropoff_address, r.created_at,
              (SELECT json_agg(json_build_object('provider', p.provider, 'method', p.method, 'amount', p.amount, 'reference', COALESCE(p.provider_ref, p.reference_id)))
                 FROM payments p WHERE p.subject_type = 'ride' AND p.subject_id::text = r.id::text AND p.status = 'completed') AS payments
         FROM ride_requests r
        WHERE COALESCE(r.refund_due, 0) > 0 AND COALESCE(r.is_test, false) = false AND COALESCE(r.internal_test, false) = false
          AND (${st === 'all' ? "r.refund_status IN ('owed','refunded')" : 'r.refund_status = $1'})
        ORDER BY r.updated_at DESC LIMIT 200`, st === 'all' ? [] : [st]);
    const owed = r.rows.filter((x) => x.refund_status === 'owed');
    res.json({ refunds: r.rows, owed: { count: owed.length, total: owed.reduce((t, x) => t + Number(x.refund_due || 0), 0) } });
  } catch (e) { console.error('internal refunds error:', e.message); res.status(500).json({ error: 'server' }); }
});
router.post('/internal/refunds/:id/refunded', internalOnly, async (req, res) => {
  try {
    const b = req.body || {}, who = String(b.by || '').trim().slice(0, 60), reference = String(b.reference || '').trim().slice(0, 120);
    if (!UUID_RE.test(String(req.params.id))) return res.status(404).json({ error: 'not_found' });
    if (!who) return res.status(400).json({ error: 'name_required' });
    if (!reference) return res.status(400).json({ error: 'reference_required' });
    const r = await pool.query(`SELECT id, tracking_code, refund_due, refund_status FROM ride_requests WHERE id = $1
                                   AND COALESCE(is_test, false) = false AND COALESCE(internal_test, false) = false`, [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'not_found' });
    const ride = r.rows[0];
    if (!Number(ride.refund_due)) return res.status(400).json({ error: 'nothing_owed' });
    if (ride.refund_status === 'refunded') return res.status(409).json({ error: 'already_refunded' });
    const paid = b.amount != null && b.amount !== '' ? Math.round(Number(b.amount)) : Number(ride.refund_due);
    if (!(paid > 0) || paid > Number(ride.refund_due)) return res.status(400).json({ error: 'bad_amount', max: Number(ride.refund_due) });
    const note = String(b.note || '').trim().slice(0, 300);
    const done = await pool.query(
      `UPDATE ride_requests SET refund_status = 'refunded', refunded_at = NOW(),
              refund_note = TRIM(COALESCE(refund_note, '') || ' | ' || $2), updated_at = NOW()
        WHERE id = $1 AND refund_status = 'owed' RETURNING id`,
      [ride.id, `refunded ref=${reference} amount=${paid} by=console:${who}` + (note ? ` note=${note}` : '')]);
    if (!done.rows.length) return res.status(409).json({ error: 'already_refunded' });
    console.warn(`[REFUND] ${ride.tracking_code}: ${paid} HTG recorded as paid by ${who}, ref ${reference}`);
    res.json({ ok: true, tracking_code: ride.tracking_code, amount: paid });
  } catch (e) { console.error('internal refund mark error:', e.message); res.status(500).json({ error: 'server' }); }
});

/* PATCH /api/rides/:id/refund — mark an owed refund as settled BY HAND.
   Jeffery, 24 Sep: "Our administration will process refunds manually and
   record the transfer reference. Do not build automatic refunds."
   So this moves no money and calls no gateway. It is the book-keeping entry
   that turns "owed" into "paid on this date with this reference", which is the
   difference between a refund somebody remembers and one that can be proved.
   Admin-only: it writes off money owed to a passenger. */
router.patch('/:id/refund', async (req, res) => {
  try {
    const { reference, note, amount } = req.body || {};
    const internalOnly = (req.body || {}).reconciled_internally === true;
    const r = await pool.query(
      `SELECT id, tracking_code, refund_due, refund_status, COALESCE(internal_test,false) AS internal_test
         FROM ride_requests WHERE id = $1`,
      [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Kous pa jwenn' });
    const ride = r.rows[0];
    /* 16 Oct 2026: "If company funds were used, reconcile the transactions
       internally without unnecessary transfers." Only for an INTERNAL test, and
       only with a note saying how; a customer refund always needs a reference. */
    if (internalOnly) {
      if (!ride.internal_test) return res.status(400).json({ error: 'Only an internal test can be reconciled without a transfer' });
      if (!note || !String(note).trim()) return res.status(400).json({ error: 'Say how it was reconciled (note)' });
      if (ride.refund_status !== 'owed') return res.status(409).json({ error: 'Nothing left to reconcile on this ride' });
      const done = await pool.query(
        `UPDATE ride_requests SET refund_status = 'reconciled', refunded_at = NOW(),
                refund_note = TRIM(COALESCE(refund_note,'') || ' | ' || $2), updated_at = NOW()
          WHERE id = $1 AND refund_status = 'owed' RETURNING id`,
        [ride.id, 'reconciled internally, no transfer: ' + String(note).trim().slice(0, 300)]);
      if (!done.rows.length) return res.status(409).json({ error: 'Nothing left to reconcile on this ride' });
      console.warn(`[RECONCILED] internal test ${ride.tracking_code} - ${ride.refund_due} HTG closed without a transfer`);
      return res.json({ status: 'reconciled', ride: ride.tracking_code, amount: Number(ride.refund_due) });
    }
    if (!reference || !String(reference).trim()) {
      return res.status(400).json({ error: 'A transfer reference is required' });
    }
    if (!Number(ride.refund_due)) {
      return res.status(400).json({ error: 'This ride has no refund owed' });
    }
    if (ride.refund_status === 'refunded') {
      /* Not an error - someone pressed twice. Say so instead of double-marking. */
      return res.status(409).json({ error: 'This refund is already recorded as paid' });
    }
    /* 16 Oct 2026: never more than is owed, recorded ONCE (two clicks cannot
       both record it), and the reason it was owed is KEPT - the note is added
       to, not overwritten. */
    const paid = amount != null && amount !== '' ? Math.round(Number(amount)) : Number(ride.refund_due);
    if (!(paid > 0) || paid > Number(ride.refund_due)) {
      return res.status(400).json({ error: 'The amount must be between 1 and ' + ride.refund_due + ' HTG' });
    }
    const done = await pool.query(
      `UPDATE ride_requests
          SET refund_status = 'refunded', refunded_at = NOW(),
              refund_note = TRIM(COALESCE(refund_note, '') || ' | ' || $2), updated_at = NOW()
        WHERE id = $1 AND refund_status = 'owed'
      RETURNING id`,
      [req.params.id,
       `refunded ref=${String(reference).trim()} amount=${paid}` + (note ? ` note=${String(note).trim()}` : '')]);
    if (!done.rows.length) return res.status(409).json({ error: 'This refund is already recorded as paid' });
    console.warn(`[REFUND SETTLED] ride ${ride.tracking_code} — ${paid} HTG, reference ${reference}`);
    res.json({ status: 'refunded', ride: ride.tracking_code, amount: paid, reference });
  } catch (err) {
    console.error('Refund record error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* GET /api/rides/earnings/owed — what is owed, grouped for a payout run.
   READ ONLY, and admin-only: it lists drivers, their payout numbers and what
   each is due. Nothing here moves money; the response says so out loud. */
router.get('/earnings/owed', async (req, res) => {
  try {
    res.json(await earnings.owed({
      since: req.query.since || null,
      until: req.query.until || null,
      recipient_type: req.query.type || null
    }));
  } catch (err) {
    console.error('Earnings read error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* POST /api/rides/earnings/backfill — record entitlements for rides that
   finished before the ledger existed. Idempotent: the unique constraint turns
   a second run into a no-op rather than a second payment. */
router.post('/earnings/backfill', async (req, res) => {
  try {
    const out = await earnings.backfill(Math.min(2000, parseInt(req.body && req.body.limit) || 500));
    console.warn(`[EARNINGS] backfill recorded ${out.rows} entitlement(s) across ${out.rides} ride(s)`);
    res.json({ ...out, note: 'Recorded as owed. Nothing has been paid.' });
  } catch (err) {
    console.error('Earnings backfill error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* ───────────────────────────────────────────────────────────────────────────
   16 Oct 2026 - REPORT A PROBLEM, ADMIN END, REFUND REVIEW.
   Jeffery: "Passengers must still have access to an emergency or report-problem
   option. An administrator can terminate an active ride and review any refund
   request. Driver earnings must not be automatically reversed because a
   passenger reports a problem."

   ⛔ A report changes NOTHING on the ride: not its status, not its payment,
   not the driver's earnings. It is a note for a person to read. The only
   things that change money are an ADMIN's decisions below, and even those only
   RECORD an obligation - no money moves (refunds are paid by hand and recorded
   with PATCH /:id/refund, as before).
   ─────────────────────────────────────────────────────────────────────────── */
const PROBLEM_CATEGORIES = ['safety', 'driver', 'route', 'price', 'vehicle', 'payment', 'other'];
const MAX_OPEN_REPORTS_PER_RIDE = 5;

/* ───────────────────────────────────────────────────────────────────────────
   18 Oct 2026 - DRIVER SCORES. Jeffery: "The passenger can leave a 5 star or 1
   star." Only the passenger who booked (her private owner key - the same key
   that opens her own booking page), only on a COMPLETED ride, once per ride.
   ─────────────────────────────────────────────────────────────────────────── */
function ownerOf(ride, req) {
  const given = String((req.body && req.body.token) || req.query.t || req.headers['x-ride-token'] || '');
  if (!ride.owner_token || !given) return false;
  const a = Buffer.from(given, 'utf8'), b = Buffer.from(String(ride.owner_token), 'utf8');
  return a.length === b.length && require('crypto').timingSafeEqual(a, b);
}

router.post('/:id/rate', async (req, res) => {
  try {
    const r = await findRide(req.params.id);
    if (!r) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (!ownerOf(r, req)) return res.status(403).json({ error: 'Se sèlman moun ki te kòmande kous la ki ka bay nòt.' });
    if (r.status !== 'completed') return res.status(409).json({ error: 'Ou ka bay nòt lè kous la fini sèlman.' });
    if (!r.driver_id) return res.status(409).json({ error: 'Pa gen chofè sou kous sa a.' });
    const stars = Number((req.body || {}).stars);
    if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: 'Chwazi 1 a 5 etwal.' });
    const comment = String((req.body || {}).comment || '').trim().slice(0, 500) || null;
    const ins = await pool.query(
      `INSERT INTO ride_ratings (ride_id, driver_id, stars, comment) VALUES ($1,$2,$3,$4)
       ON CONFLICT (ride_id) DO NOTHING RETURNING stars`, [r.id, r.driver_id, stars, comment]);
    if (!ins.rows.length) return res.status(409).json({ error: 'Ou deja bay nòt pou kous sa a.', already: true });
    console.warn(`[RATING] ${r.tracking_code}: ${stars} star(s)` + (comment ? ' with a comment' : ''));
    res.status(201).json({ ok: true, stars, message: 'Mèsi! Nòt ou an anrejistre.' });
  } catch (err) {
    console.error('rate error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.get('/:id/rating', async (req, res) => {
  try {
    const r = await findRide(req.params.id);
    if (!r) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (!ownerOf(r, req)) return res.status(403).json({ error: 'Forbidden' });
    const q = await pool.query('SELECT stars, comment, created_at FROM ride_ratings WHERE ride_id = $1', [r.id]);
    res.json(q.rows.length ? { rated: true, stars: q.rows[0].stars, comment: q.rows[0].comment }
                           : { rated: false, can_rate: r.status === 'completed' && !!r.driver_id });
  } catch (err) {
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

async function findRide(param) {
  const isUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(param);
  const q = await pool.query(
    `SELECT * FROM ride_requests WHERE ${isUUID ? 'id = $1' : 'tracking_code = $1'}`,
    [isUUID ? param : String(param || '').toUpperCase()]);
  return q.rows[0] || null;
}

router.post('/:id/report-problem', async (req, res) => {
  try {
    const b = req.body || {};
    const ride = await findRide(req.params.id);
    if (!ride) return res.status(404).json({ error: 'Kous pa jwenn' });
    const reporter = String(b.reporter || 'rider').toLowerCase() === 'driver' ? 'driver' : 'rider';
    const category = PROBLEM_CATEGORIES.includes(String(b.category || '').toLowerCase())
      ? String(b.category).toLowerCase() : 'other';
    const message = String(b.message || '').trim().slice(0, 1000);
    if (!message && category === 'other') {
      return res.status(400).json({ error: 'Ekri ki pwoblèm nan.' });
    }
    const open = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ride_problems WHERE ride_id = $1 AND status = 'open'`, [ride.id]);
    if (open.rows[0].n >= MAX_OPEN_REPORTS_PER_RIDE) {
      return res.status(429).json({ error: 'Nou deja resevwa pwoblèm ou yo. Ekip la ap egzamine yo.' });
    }
    const ins = await pool.query(
      `INSERT INTO ride_problems (ride_id, tracking_code, reporter, category, message,
                                  refund_requested, ride_status_at_report)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at`,
      [ride.id, ride.tracking_code, reporter, category, message || null,
       !!b.refund_requested && reporter === 'rider', ride.status]);
    console.warn(`[PROBLEM] ride ${ride.tracking_code} - ${reporter} reported "${category}"` +
                 (b.refund_requested ? ' and asks for a refund' : '') + ' (ride unchanged)');
    res.status(201).json({
      ok: true, report_id: ins.rows[0].id,
      message: reporter === 'rider'
        ? 'Nou resevwa l. Yon moun nan ekip MsouWout ap egzamine l. Si ou an danje, sèvi ak bouton SOS la.'
        : 'Nou resevwa l. Yon administratè ap egzamine l.'
    });
  } catch (err) {
    console.error('report-problem error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* What was actually paid for a ride, and how much of it is already owed or
   given back - the ceiling for any refund decision. */
function refundRoom(r) {
  const paid = String(r.payment_status || '').toLowerCase() === 'paid'
    ? (Number(r.total_with_protection) > 0 ? Number(r.total_with_protection) : Number(r.price || 0)) : 0;
  const already = Number(r.refund_due) || 0;
  return { paid: Math.round(paid), already, room: Math.max(0, Math.round(paid - already)) };
}

/* POST /api/rides/:id/internal-test - admin only. { note, internal_test?: false to undo }
   Marks a ride as an authorised internal test (real money). Nothing is deleted
   and the payment row is untouched; the ride simply stops counting as business
   (it is is_test too, so revenue/earnings/DASH/qualification all skip it).
   Driver earnings already recorded and NOT yet paid out are set aside
   ('excluded_test'); anything already PAID OUT is left alone and reported. */
router.post('/:id/internal-test', async (req, res) => {
  try {
    const r = await findRide(req.params.id);
    if (!r) return res.status(404).json({ error: 'Kous pa jwenn' });
    const undo = (req.body || {}).internal_test === false;
    const note = String((req.body || {}).note || '').trim().slice(0, 300);
    if (undo) {
      if (!r.internal_test) return res.status(409).json({ error: 'This ride is not marked as an internal test' });
      await pool.query(
        `UPDATE ride_requests SET internal_test = false, is_test = false,
                internal_test_note = TRIM(COALESCE(internal_test_note,'') || ' | unmarked: ' || $2), updated_at = NOW()
          WHERE id = $1`, [r.id, note || 'no reason given']);
      await pool.query(`UPDATE ride_earnings SET status = 'pending' WHERE ride_id = $1 AND status = 'excluded_test'`, [r.id]);
      console.warn(`[INTERNAL TEST] ride ${r.tracking_code} UNMARKED: ${note}`);
      return res.json({ ok: true, ride: r.tracking_code, internal_test: false });
    }
    if (!note) return res.status(400).json({ error: 'A note is required (who tested, why)' });
    /* Only a FINISHED ride: is_test also decides which drivers may see a ride,
       so flipping it on a live one would change who can serve it. */
    if (!['completed', 'cancelled', 'expired', 'no_driver'].includes(String(r.status || '').toLowerCase())) {
      return res.status(409).json({ error: 'Only a finished ride can be classified (this one is ' + r.status + ')' });
    }
    await pool.query(
      `UPDATE ride_requests SET internal_test = true, is_test = true, internal_test_at = NOW(),
              internal_test_note = $2, updated_at = NOW()
        WHERE id = $1`, [r.id, note]);
    const ex = await pool.query(
      `UPDATE ride_earnings SET status = 'excluded_test' WHERE ride_id = $1 AND status = 'pending' RETURNING id`, [r.id]);
    const paidOut = await pool.query(
      `SELECT COUNT(*)::int AS n FROM ride_earnings WHERE ride_id = $1 AND status IN ('approved','paid')`, [r.id]);
    console.warn(`[INTERNAL TEST] ride ${r.tracking_code} marked: ${note}` +
                 (ex.rowCount ? ` - ${ex.rowCount} unpaid earning(s) set aside` : ''));
    res.json({ ok: true, ride: r.tracking_code, internal_test: true,
               earnings_set_aside: ex.rowCount, earnings_already_paid_untouched: paidOut.rows[0].n,
               refund_due: Number(r.refund_due) || 0, refund_status: r.refund_status || null });
  } catch (err) {
    console.error('internal-test error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

/* POST /api/rides/problems/:pid/review - admin only.
   { decision: 'refund' | 'no_refund', amount?, note? }
   'refund' RECORDS an amount owed back to the passenger (on the money page,
   paid by hand like every other refund). The driver's earnings are NOT
   touched - Jeffery: "must not be automatically reversed". */
router.post('/problems/:pid/review', async (req, res) => {
  const client = await pool.connect();
  try {
    const b = req.body || {};
    const decision = b.decision === 'refund' ? 'refund' : (b.decision === 'no_refund' ? 'no_refund' : null);
    if (!decision) return res.status(400).json({ error: "decision must be 'refund' or 'no_refund'" });
    await client.query('BEGIN');
    const pq = await client.query(`SELECT * FROM ride_problems WHERE id = $1 FOR UPDATE`, [req.params.pid]);
    if (!pq.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Report not found' }); }
    const p = pq.rows[0];
    if (p.status !== 'open') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This report was already reviewed' }); }
    const rq = await client.query(`SELECT * FROM ride_requests WHERE id = $1 FOR UPDATE`, [p.ride_id]);
    const r = rq.rows[0];
    let amount = 0;
    if (decision === 'refund') {
      const room = refundRoom(r);
      amount = Math.round(Number(b.amount));
      if (!(amount > 0) || amount > room.room) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Refund must be between 1 and ' + room.room + ' HTG (paid ' + room.paid +
                                     ' HTG, already owed/refunded ' + room.already + ' HTG)' });
      }
      if (r.refund_status === 'refunded') {
        /* A second refund on a ride whose first one is already recorded as
           paid: keep the record honest - the new amount is owed again. */
      }
      await client.query(
        `UPDATE ride_requests
            SET refund_due = COALESCE(refund_due, 0) + $2, refund_status = 'owed', refunded_at = NULL,
                refund_note = TRIM(COALESCE(refund_note, '') || ' | ' || $3), updated_at = NOW()
          WHERE id = $1`,
        [r.id, amount, `admin approved ${amount} HTG after problem report #${p.id}` +
                        (b.note ? ': ' + String(b.note).trim().slice(0, 300) : '')]);
    }
    await client.query(
      `UPDATE ride_problems SET status = 'reviewed', decision = $2, refund_amount = $3,
              admin_note = $4, reviewed_at = NOW() WHERE id = $1`,
      [p.id, decision, amount, b.note ? String(b.note).trim().slice(0, 500) : null]);
    await client.query('COMMIT');
    console.warn(`[PROBLEM REVIEWED] ride ${p.tracking_code} report #${p.id} - ${decision}` +
                 (amount ? ' ' + amount + ' HTG recorded as owed (nothing sent)' : '') + '; driver earnings untouched');
    res.json({ ok: true, decision, refund_recorded: amount, driver_earnings_changed: false,
               note: amount ? 'Recorded as owed on the money page. Nothing has been paid.' : undefined });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (e) {}
    console.error('problem review error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  } finally { client.release(); }
});

/* POST /api/rides/:id/admin-end - admin only.
   { outcome: 'completed' | 'cancelled', reason, refund_amount? }
   'completed': the ride happened (or most of it) - it is closed as finished and
     the driver's earnings are recorded exactly as if he had pressed "complete".
   'cancelled': the ride should not count - no driver earnings are created.
     If it was paid, refund_amount (0..paid) is RECORDED as owed. Nothing is sent.
   Works on an accepted or started ride; never on one already finished. */
router.post('/:id/admin-end', async (req, res) => {
  try {
    const b = req.body || {};
    const outcome = b.outcome === 'completed' ? 'completed' : (b.outcome === 'cancelled' ? 'cancelled' : null);
    if (!outcome) return res.status(400).json({ error: "outcome must be 'completed' or 'cancelled'" });
    const reason = String(b.reason || '').trim().slice(0, 300);
    if (!reason) return res.status(400).json({ error: 'A reason is required' });
    const r = await findRide(req.params.id);
    if (!r) return res.status(404).json({ error: 'Kous pa jwenn' });
    if (!['accepted', 'in_progress', 'emergency', 'monitoring'].includes(r.status)) {
      return res.status(409).json({ error: 'Only an accepted or started ride can be ended here (this one is ' + r.status + ')' });
    }
    if (outcome === 'completed') {
      if (!r.started_at) return res.status(409).json({ error: 'This ride never started - end it as cancelled instead' });
      const up = await pool.query(
        `UPDATE ride_requests SET status = 'completed', completed_at = NOW(), updated_at = NOW(),
                cancel_reason = $2
          WHERE id = $1 AND status = $3 RETURNING id`,
        [r.id, 'ended by administrator: ' + reason, r.status]);
      if (!up.rows.length) return res.status(409).json({ error: 'The ride changed - reload' });
      const rec = await earnings.recordForRide(r.id).catch(e => ({ error: e.message }));
      console.warn(`[ADMIN END] ride ${r.tracking_code} closed as COMPLETED: ${reason}`);
      return res.json({ status: 'completed', ended_by: 'admin', earnings: rec });
    }
    const room = refundRoom(r);
    const refund = b.refund_amount == null || b.refund_amount === '' ? null : Math.round(Number(b.refund_amount));
    if (room.paid > 0 && refund == null) {
      return res.status(400).json({ error: 'This ride was paid (' + room.paid + ' HTG). Say how much is owed back: refund_amount 0 to ' + room.room });
    }
    if (refund != null && (!(refund >= 0) || refund > room.room)) {
      return res.status(400).json({ error: 'refund_amount must be 0 to ' + room.room + ' HTG' });
    }
    const owed = refund || 0;
    const up = await pool.query(
      `UPDATE ride_requests
          SET status = 'cancelled', cancelled_by = 'admin', cancel_fee = 0, cancel_reason = $2,
              refund_due = COALESCE(refund_due, 0) + $3,
              refund_status = CASE WHEN $3 > 0 THEN 'owed' ELSE refund_status END,
              updated_at = NOW()
        WHERE id = $1 AND status = $4 RETURNING id`,
      [r.id, 'ended by administrator: ' + reason, owed, r.status]);
    if (!up.rows.length) return res.status(409).json({ error: 'The ride changed - reload' });
    if (r.driver_id) {
      alerts.alertRideGone(r.driver_id, r, 'cancelled_by_admin')
        .catch(e => console.error('[ALERTS] admin-end notice failed:', e.message));
    }
    console.warn(`[ADMIN END] ride ${r.tracking_code} closed as CANCELLED: ${reason}` +
                 (owed ? ` - ${owed} HTG recorded as owed (nothing sent)` : ''));
    res.json({ status: 'cancelled', ended_by: 'admin', refund_recorded: owed });
  } catch (err) {
    console.error('admin-end error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// POST /api/rides/:id/emergency — Trigger SOS panic
router.post('/:id/emergency', async (req, res) => {
  try {
    const { lat, lng, phone, name } = req.body;
    const param = req.params.id;
    const isUUID = /^[0-9a-f]{8}-/.test(param);
    const ride = await pool.query(
      `SELECT * FROM ride_requests WHERE ${isUUID ? 'id = $1' : 'tracking_code = $1'}`,
      [param]
    );

    /* 🛑 16 Oct 2026: this old door still wrote 'emergency' into STATUS - the
       exact bug that stranded MW-8EF6GP6 on 28 Sep (/complete only accepts
       'in_progress'). Nothing in the apps calls it any more, but it is public,
       so anybody with a tracking code could freeze a ride. Safety is a flag
       ABOUT a ride: same column /api/safety/sos uses, status untouched. */
    if (ride.rows.length > 0) {
      await pool.query(
        `UPDATE ride_requests SET safety_state = 'emergency', safety_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [ride.rows[0].id]
      );
    }

    await pool.query(
      `INSERT INTO sos_alerts (phone, name, lat, lng, ride_id, platform, status, created_at)
       VALUES ($1, $2, $3, $4, $5, 'msouwout', 'active', NOW())`,
      [phone || ride.rows[0]?.customer_phone || 'unknown', name || '', lat || null, lng || null, ride.rows[0]?.id || null]
    );

    res.status(201).json({ message: 'SOS voye! Ekip sekirite ap reponn.', status: 'active' });
  } catch (err) {
    console.error('Emergency error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

// GET /api/rides/:id/track — Get live tracking data for a ride
/* ───────────────────────────────────────────────────────────────────────────
   "Fix the PIN recovery problem properly. We cannot have passengers contacting
   you to retrieve their PIN manually." - 27 Sep.

   The PIN and the private key are sent once, in the answer to the booking. If
   that answer is lost, or she clears her browser, or opens her link on another
   phone, she has neither - and the only route back was me reading it off the
   database. That is not a product.

   She proves who she is with the PHONE NUMBER SHE BOOKED WITH. That is the
   same bar the rest of the passenger side uses, and it is a real second factor
   here: the tracking code alone does not open it, and the phone number alone
   is useless without the code.

   ⚠️ The answer is deliberately the SAME for "no such ride" and "wrong
   number". Different answers turn this into a way to ask which phone number
   booked a given ride.
   =========================================================================== */
/* She has been told nobody has accepted yet and pressed "keep waiting".
   ⛔ Deliberately NOT owner-gated: the alternative is a passenger who cannot
   keep her own ride alive because the answer to her booking got lost. The
   worst a stranger can do here is keep somebody's ride open longer. */
router.post('/:id/keep-waiting', async (req, res) => {
  try {
    const param = req.params.id;
    const isUUID = /^[0-9a-f]{8}-/.test(param);
    const q = await pool.query(
      `UPDATE ride_requests
          SET keep_waiting_until = NOW() + make_interval(mins => $1), updated_at = NOW()
        WHERE ${isUUID ? 'id = $2' : 'tracking_code = $2'} AND status = 'searching'
        RETURNING tracking_code, keep_waiting_until`,
      [dispatch.KEEP_WAITING_MIN, param]);
    if (!q.rows.length) {
      return res.status(409).json({ error: 'Kous sa a pa ap chèche chofè ankò.' });
    }
    res.json({ ok: true, keep_waiting_until: q.rows[0].keep_waiting_until,
               minutes: dispatch.KEEP_WAITING_MIN });
  } catch (err) {
    console.error('keep-waiting error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.post('/:id/recover', async (req, res) => {
  try {
    const param = req.params.id;
    const given = String((req.body || {}).phone || '').replace(/[^0-9]/g, '');
    if (given.length < 6) {
      return res.status(400).json({ error: 'Mete nimewo telefòn ou te itilize pou kòmande a.' });
    }
    const isUUID = /^[0-9a-f]{8}-/.test(param);
    const q = await pool.query(
      `SELECT id, tracking_code, ride_pin, owner_token, status,
              customer_phone, passenger_phone, orderer_phone, is_delegated
         FROM ride_requests WHERE ${isUUID ? 'id = $1' : 'tracking_code = $1'}`, [param]);

    const DENY = { error: 'Nou pa jwenn yon kous ki gen nimewo sa a.' };
    if (!q.rows.length) return res.status(404).json(DENY);
    const ride = q.rows[0];

    /* Any of the numbers attached to the ride may claim it: on a delegated
       ride the person IN the car is not the person who ordered it, and both
       have a legitimate need for the PIN. Compared on the last 8 digits so
       +509 / 509 / bare local all match. */
    const tail = v => String(v || '').replace(/[^0-9]/g, '').slice(-8);
    const mine = tail(given);
    const allowed = [ride.customer_phone, ride.passenger_phone, ride.orderer_phone]
      .map(tail).filter(Boolean);
    if (!mine || !allowed.includes(mine)) return res.status(404).json(DENY);

    if (['completed', 'cancelled'].includes(ride.status)) {
      return res.status(409).json({ error: 'Kous sa a fini deja.', status: ride.status });
    }

    console.warn(`[RECOVER] PIN + key re-issued for ${ride.tracking_code}`);
    /* Hand back BOTH. The key is what makes her own page work again - without
       it she would recover the PIN and still be treated as a stranger. */
    res.locals.sendOwnerToken = true;
    res.json({
      ok: true,
      ride_id: ride.id,
      tracking_code: ride.tracking_code,
      ride_pin: ride.ride_pin,
      owner_token: ride.owner_token,
      status: ride.status
    });
  } catch (err) {
    console.error('Recover error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

router.get('/:id/track', async (req, res) => {
  try {
    const param = req.params.id;
    const isUUID = /^[0-9a-f]{8}-/.test(param);
    const result = await pool.query(
      `SELECT r.*, d.full_name as driver_name, d.phone as driver_phone,
              d.vehicle_type, d.license_plate, d.photo_url as driver_photo,
              d.current_lat as driver_lat, d.current_lng as driver_lng,
              d.last_location_update
       FROM ride_requests r
       LEFT JOIN drivers d ON r.driver_id = d.id
       WHERE ${isUUID ? 'r.id = $1' : 'r.tracking_code = $1'}`,
      [param]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Kous pa jwenn' });
    }

    const ride = result.rows[0];

    /* ── WHO IS ASKING ────────────────────────────────────────────────────
       27 Sep, his words: "Separate the passenger's private booking page from
       the family tracking link."

       The answer is a secret the viewer cannot invent. `?t=` is compared
       against owner_token, which was handed to the ordering app once and never
       again. It is NOT `?shared=1`, which is what this used to turn on - the
       viewer types that, so a forwarded link became an owner link by deleting
       four characters.

       Compared in constant time: a plain === on a secret leaks its prefix to
       anyone patient enough to time the answers. */
    const givenToken = String(req.query.t || req.headers['x-ride-token'] || '');
    const isOwner = (() => {
      if (!ride.owner_token || !givenToken) return false;
      const a = Buffer.from(givenToken, 'utf8');
      const b = Buffer.from(String(ride.owner_token), 'utf8');
      return a.length === b.length && require('crypto').timingSafeEqual(a, b);
    })();
    /* 🚨🚨 The PIN is GONE from this endpoint. `?pin=1` was decided by a query
       string that anybody could type, on a route reached with a tracking code
       that is designed to be forwarded - so "only the owner sees it" was never
       true. The PIN is issued and displayed in the ordering app, which is the
       one place that can tell the passenger apart from someone she sent the
       link to.
       ⚠️ rider.name and rider.phone DO remain: the panic button posts them as
       "who is in trouble", and an alert that cannot say who raised it is worse
       than the privacy it protects. Flagged to Jeffery rather than quietly
       weakening the safety feature. The proper fix is a private owner link. */
    const trackResponse = {
      ride_id: ride.id,
      tracking_code: ride.tracking_code,
      status: ride.status,
      pickup: { lat: ride.pickup_lat, lng: ride.pickup_lng, address: ride.pickup_address },
      dropoff: { lat: ride.dropoff_lat, lng: ride.dropoff_lng, address: ride.dropoff_address },
      pickup_address: ride.pickup_address,
      dropoff_address: ride.dropoff_address,
      /* ⛔ The family link gets NOTHING that identifies the passenger. Her
         name and number are the whole reason this separation exists, so they
         are attached below only when the token matched - never here, where a
         later edit could widen them back without anyone noticing. */
      is_owner: isOwner,
      driver: ride.driver_id ? {
        name: ride.driver_name,
        phone: ride.driver_phone,
        vehicle_type: ride.vehicle_type,
        license_plate: ride.license_plate,
        photo: ride.driver_photo,
        lat: ride.driver_lat,
        lng: ride.driver_lng,
        location_updated: ride.last_location_update,
        rating: ride.driver_id ? await ratings.driverScore(ride.driver_id).catch(() => null) : null
      } : null,
      price: ride.price,
      /* 🚨 23 Sep: the tracking page could not take money because it was never
         told what the ride costs or whether it had been settled. `price` alone
         UNDER-CHARGES every ride that has DASH protection on it - the amount
         the server actually bills is total_with_protection. None of these three
         are personal data, so a shared tracking link may see them; what a
         shared viewer must NOT get is the pay button, and that is decided in
         the page, not here. */
      total_with_protection: ride.total_with_protection,
      payment_status: ride.payment_status,
      payment_method: ride.payment_method,
      /* So a passenger who paid and then cancelled is TOLD what she is owed,
         rather than being left to work it out or to assume she lost it. */
      cancel_fee: ride.cancel_fee,
      refund_due: ride.refund_due,
      refund_status: ride.refund_status,
      /* So the page can say "your driver could not make it, we are finding
         another one" instead of silently dropping back to a searching screen
         that looks like the ride was never accepted. */
      reassigned_count: ride.reassigned_count || 0,
      /* A flag ABOUT the ride, beside it - never instead of its status. */
      safety_state: ride.safety_state || null,
      distance_km: ride.distance_km,
      duration_min: ride.duration_min,
      ride_type: ride.ride_type,
      started_at: ride.started_at,
      created_at: ride.created_at
    };

    // Include medical protection info
    if (ride.medical_protection) {
      trackResponse.medical_protection = true;
      trackResponse.medical_fee = ride.medical_fee;
    }

    // Include delegation info
    if (ride.is_delegated) {
      trackResponse.is_delegated = true;
      if (isOwner) {   // 3 Dec 2026: names + phones only to whoever booked it, not to anyone holding the link
        trackResponse.orderer = { name: ride.orderer_name, phone: ride.orderer_phone };
        trackResponse.passenger = { name: ride.passenger_name, phone: ride.passenger_phone };
      }
      trackResponse.share_link = `${req.protocol}://${req.get('host')}/api/rides/${ride.tracking_code}/track`;
    }

    /* How long she has been waiting, and whether we are still promising
       anything. Read-only, so polling it costs nothing. */
    Object.assign(trackResponse, dispatch.waitState(ride));
    trackResponse.expired = ride.status === 'expired';
    if (ride.status === 'expired') trackResponse.expire_reason = ride.expire_reason;

    /* Owner-only. Everything here is either personal data or a credential. */
    if (isOwner) {
      trackResponse.rider = { name: ride.customer_name, phone: ride.customer_phone };
      /* The PIN comes back for the owner. It used to be read out of
         localStorage, which loses it the moment she clears her browser or
         opens the link on a different phone - and then she cannot start the
         ride she paid for. A 32-character secret in the URL is a better key
         than a value the browser may silently discard. */
      trackResponse.ride_pin = ride.ride_pin;
    }

    res.json(trackResponse);
  } catch (err) {
    console.error('Track ride error:', err);
    res.status(500).json({ error: 'Erè sèvè' });
  }
});

module.exports = router;
