const pool = require('../db/pool');

// ── Confirmed fare + money model (Jeffery, 2026-07-18) ──────────────────────
// Per-vehicle fare = base + (distance_km × per_km), × single highest surge,
// floored at the vehicle minimum. Commission 20% MsouWout / 80% driver.
// DASH Protection is a FLAT 25 HTG per completed ride: 12.50 from the rider
// (added on top of the fare) + 12.50 from the driver (deducted from his share).
// The 25 pot splits 80% to the DASH medical fund (20) / 20% to MsouWout (5).
// Only ONE surge applies at a time — the highest applicable, never stacked.
const DEFAULT_CONFIG = {
  // Base + per-km + minimum, per vehicle
  base_fare_moto: 175,
  base_fare_car: 200,
  price_per_km_moto: 40,
  price_per_km_car: 60,
  minimum_fare_moto: 200,
  minimum_fare_car: 250,
  // Waiting fee (charged per minute after the free window; applied by the driver app)
  waiting_per_min_moto: 5,
  waiting_per_min_car: 8,
  waiting_free_min: 3,
  // Money split
  commission_rate: 0.20,        // MsouWout share of the fare
  /* The two halves of the 25 HTG pot. Kept at 12.5 each because that is the
     AGREEMENT; calculateMedicalFee() turns them into the whole gourdes that
     are actually charged - 13 from the rider, 12 from the driver - because
     nothing in this platform moves half a gourde. */
  dash_fee_rider: 12.5,         // rider pays on top of the fare  → charged 13
  dash_fee_driver: 12.5,        // deducted from the driver share → charged 12

  /* ═══ THE SHARED-MOTO EXTRA PASSENGER ══════════════════════════════════
     Jeffery, 8 Oct, after agreeing it with Dr Laroche:
       "Additional passenger pays 50 HTG · DASH Kouvèti Aksidan 13 ·
        Driver receives 27 · MsouWout receives 10 · Total 50"
       "No additional charge to the passenger."
       "Keep the original passenger's DASH allocation unchanged."

     🔑 THE 50 ALREADY EXISTS AND IS ALREADY COLLECTED. The booking page has
     carried "Pasaje anplis (+50 HTG)" for months; the 50 is folded into the
     fare and billed with the ride. So nothing new is charged to anybody - the
     only change is where the 50 goes afterwards.

     🔑 AND MSOUWOUT'S 10 NEEDS NO CODE AT ALL. The 50 rides inside `price`,
     so the ordinary 20% commission already takes exactly 10 of it and leaves
     40 with the driver. Getting to 27/13 is therefore ONE movement: 13 HTG
     from the driver to DASH, per confirmed extra passenger. That is why the
     commission structure he told me not to touch is genuinely untouched. */
  /* 🚨 PER VEHICLE. Jeffery, 8 Oct: "This feature is NOT limited to
     motorcycles. It must work for BOTH MOTO AND CARS... Each additional
     passenger pays the existing shared-ride fee applicable to their vehicle
     type. Do not invent or change car pricing."

     ⛔ THERE IS NO EXISTING CAR FEE. The booking page offers a moto "Pasaje
     anplis (+50 HTG)" and, for a car, only "Estòp anplis (+75)" and "Gwo bagaj
     (+100)" - which are a stop and luggage, not people, and he said
     explicitly not to confuse them. So the car fee is left at 0, meaning NOT
     CONFIGURED, and a car extra passenger is refused rather than registered
     for nothing. Owing DASH 13 out of a fee that was never charged would come
     straight out of the driver's pocket. One number from him switches it on. */
  extra_passenger_fee_moto: 50,
  /* ✅ APPROVED 9 Oct, in his words: "I officially approve 75 HTG per
     additional passenger: DASH 13, MsouWout 15, Driver 47." Those three are
     not written out here - calculateExtraPassenger() derives them from this
     fee and the ordinary commission rate, and lands on exactly 13/15/47, so
     they cannot drift apart from the agreement. */
  extra_passenger_fee_car: 75,
  /* How many EXTRA people may be registered beyond the one who booked.
     "Moto: one additional passenger… Cars: multiple additional passengers, up
     to the vehicle's legally permitted seating capacity." A saloon carries
     four passengers, so three beyond the booker. */
  /* I read "moto upto 3 passenger" as three people on the bike and said so
     rather than guessing. He corrected it the next day: "MOTO CAPACITY is 2
     passengers." So a moto carries two people - the one who booked and ONE
     more - which is also the only number that is safe on a motorbike.
     Cars: "limited to three additional passengers where the vehicle's legal
     seating capacity permits." */
  extra_passenger_max_moto: 1,   // 2 people on the bike in total
  extra_passenger_max_car: 3,    // 4 people in the car in total
  extra_passenger_dash: 13,     // moved from the driver's share to DASH
  dash_msouwout_share: 0.20,    // MsouWout cut of the 25 HTG DASH pot (→ 5); rest (20) to DASH fund
  road_factor: 1.30,            // straight-line → road distance factor
  // Cancellation
  /* 🚨 24 Sep 2026 — ZERO FOR THE LAUNCH, on Jeffery's instruction:
     "make passenger cancellation free before a ride starts ... set the
     cancellation fee to zero for the launch period. Keep the fee configurable
     so we can change it later without rebuilding the system."
     It stays a normal config value, editable from the admin screen, and the
     cancellation is still RECORDED with cancelled_by and a reason so repeated
     no-shows remain visible - he asked for that explicitly. Putting a number
     back here (or in the admin) re-arms it with no code change. */
  cancel_fee: 0,                // charged to rider after the grace window, paid to the driver
  cancel_grace_sec: 120,        // free-cancel window after a driver accepts
  // Surge — expressed as a fraction added (0.15 = +15%). Single highest applies.
  dynamic_pricing: 1,
  surge_peak_moto: 0.15,
  surge_peak_car: 0.15,
  surge_night_moto: 0.15,
  surge_night_car: 0.15,
  surge_demand_moto: 0.20,
  surge_demand_car: 0.25,
  surge_rain_moto: 0.20,
  surge_rain_car: 0.25,
  peak_morning_start: 7,
  peak_morning_end: 9,
  peak_evening_start: 16,
  peak_evening_end: 19,
  night_start: 22,
  night_end: 5,
  demand_threshold: 5,
  max_surge_pct: 0.50,

  /* ═══ 4 Dec 2026 - Jeffery, OPTION A ═══════════════════════════════════
     "prepare a 15% increase in Moto and Machin ride fares ... The 15%
     increase applies to the ride fare only, not the fixed DASH contribution
     ... The new rates are configurable through the admin dashboard."
     ONE number, applied to the ride fare (base + distance, surge, minimum)
     and to nothing else: extras, DASH and the commission rate are untouched.
     0 = today's fares. It is switched on from the console, never by a deploy,
     so turning it on or off is a recorded decision rather than a code change.
     0.15 = +15%. */
  ride_fare_adjust_pct: 0,
  /* A/C on a car: +5% (client 2026-07-28). Applied ONCE, after the
     adjustment, so it is 5% of the new fare - never 5% added twice. It
     used to live only in the booking page, so the server could not check it. */
  ac_surcharge: 0.05,
  /* Fixed extras the page offers for a car (the extra PASSENGER fees are
     above, with their DASH split). Not touched by the 15%. */
  extra_stop_fee_car: 75,
  luggage_fee_car: 100,
  /* What the payment provider keeps, per method - used ONLY by the
     sustainability report, never charged to anybody. 0 until Jeffery
     confirms SolutionIP's real rate. */
  gateway_fee_pct_moncash: 0,
  gateway_fee_pct_natcash: 0,

  /* ═══ RESTORED CATEGORIES (April 2026 MyPlopPlop, commit 703abd6) ═══════
     April showed only a STARTING price: "Premium - Depi 500 HTG", "Blende -
     Depi 1500 HTG". Those are kept as the minimum fares. April had no per-km
     rate for them, so rather than invent one they use Machin's base and
     per-km (both editable in the console). The 15% adjustment is for Moto and
     Machin only, as Jeffery asked. */
  base_fare_premium: 200,
  price_per_km_premium: 60,
  minimum_fare_premium: 500,
  base_fare_blende: 200,
  price_per_km_blende: 60,
  minimum_fare_blende: 1500,
  /* Blende stays OFF for public bookings until certification, driver checks,
     insurance and security procedures are confirmed (Jeffery, 4 Dec). */
  category_blende_public: 0,
  category_premium_enabled: 1
};

/* Sane bounds for every editable number. A typo in the console ("150" for
   a 15% adjustment, a negative base fare) is refused with the reason instead
   of going live on every booking at once. [min, max] */
const LIMITS = {
  base_fare_moto: [0, 5000], base_fare_car: [0, 5000],
  price_per_km_moto: [0, 1000], price_per_km_car: [0, 1000],
  minimum_fare_moto: [0, 5000], minimum_fare_car: [0, 5000],
  waiting_per_min_moto: [0, 200], waiting_per_min_car: [0, 200], waiting_free_min: [0, 60],
  commission_rate: [0, 0.5],
  dash_fee_rider: [0, 200], dash_fee_driver: [0, 200],
  extra_passenger_fee_moto: [0, 1000], extra_passenger_fee_car: [0, 1000],
  extra_passenger_max_moto: [0, 3], extra_passenger_max_car: [0, 6],
  extra_passenger_dash: [0, 200], dash_msouwout_share: [0, 1],
  road_factor: [1, 2], cancel_fee: [0, 2000], cancel_grace_sec: [0, 3600],
  dynamic_pricing: [0, 1],
  surge_peak_moto: [0, 1], surge_peak_car: [0, 1], surge_night_moto: [0, 1], surge_night_car: [0, 1],
  surge_demand_moto: [0, 1], surge_demand_car: [0, 1], surge_rain_moto: [0, 1], surge_rain_car: [0, 1],
  peak_morning_start: [0, 23], peak_morning_end: [0, 24], peak_evening_start: [0, 23], peak_evening_end: [0, 24],
  night_start: [0, 23], night_end: [0, 24], demand_threshold: [1, 1000], max_surge_pct: [0, 1],
  ride_fare_adjust_pct: [-0.5, 1], ac_surcharge: [0, 0.5],
  extra_stop_fee_car: [0, 2000], luggage_fee_car: [0, 2000],
  gateway_fee_pct_moncash: [0, 0.2], gateway_fee_pct_natcash: [0, 0.2],
  base_fare_premium: [0, 10000], price_per_km_premium: [0, 2000], minimum_fare_premium: [0, 20000],
  base_fare_blende: [0, 20000], price_per_km_blende: [0, 5000], minimum_fare_blende: [0, 50000],
  category_blende_public: [0, 1], category_premium_enabled: [0, 1]
};

/* Check a set of changes against LIMITS. Returns { ok, clean, errors }. */
function validateChanges(updates) {
  const clean = {}, errors = [];
  for (const key of Object.keys(updates || {})) {
    if (!(key in DEFAULT_CONFIG)) continue;               // unknown keys are ignored, as before
    const v = Number(updates[key]);
    if (updates[key] === '' || updates[key] === null || !Number.isFinite(v)) { errors.push({ key, error: 'not_a_number' }); continue; }
    const lim = LIMITS[key];
    if (lim && (v < lim[0] || v > lim[1])) { errors.push({ key, error: 'out_of_range', min: lim[0], max: lim[1] }); continue; }
    clean[key] = v;
  }
  return { ok: errors.length === 0, clean, errors };
}

let weatherCache = { rain: false, ts: 0 };
const WEATHER_TTL = 10 * 60 * 1000;
const PAP_LAT = 18.54;
const PAP_LNG = -72.34;

async function checkRain() {
  if (Date.now() - weatherCache.ts < WEATHER_TTL) return weatherCache.rain;
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${PAP_LAT}&longitude=${PAP_LNG}&current=rain,showers&timezone=America/Port-au-Prince`;
    const resp = await fetch(url, { signal: AbortSignal.timeout(4000) });
    const data = await resp.json();
    const rain = (data.current?.rain || 0) > 0 || (data.current?.showers || 0) > 0;
    weatherCache = { rain, ts: Date.now() };
    return rain;
  } catch (err) {
    console.error('Weather check failed:', err.message);
    return weatherCache.rain;
  }
}

async function getActiveRideCount() {
  try {
    const result = await pool.query(
      `SELECT COUNT(*) FROM ride_requests WHERE status IN ('searching','accepted','in_progress')
         AND COALESCE(is_test,false) = false
         AND created_at > NOW() - INTERVAL '30 minutes'`  /* 🔑 my test rides must never
            push surge pricing up for a real customer */
    );
    return parseInt(result.rows[0].count) || 0;
  } catch (err) {
    return 0;
  }
}

// Returns the SINGLE highest applicable surge for a vehicle (never stacked).
// { multiplier, pct, type, factors } — multiplier is 1 + pct.
async function getDynamicSurge(config, rideType) {
  const v = (rideType === 'moto' || !rideType) ? 'moto' : (['car', 'premium', 'blende'].includes(rideType) ? 'car' : 'moto');
  if (!config.dynamic_pricing) {
    return { multiplier: 1.0, pct: 0, type: null, factors: [] };
  }

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Port-au-Prince' }));
  const hour = now.getHours();
  const candidates = [];

  const isPeakMorning = hour >= config.peak_morning_start && hour < config.peak_morning_end;
  const isPeakEvening = hour >= config.peak_evening_start && hour < config.peak_evening_end;
  if (isPeakMorning || isPeakEvening) {
    candidates.push({ type: 'peak_traffic', label: 'Trafik wo', pct: config[`surge_peak_${v}`] });
  }

  const isNight = hour >= config.night_start || hour < config.night_end;
  if (isNight) {
    candidates.push({ type: 'night', label: 'Lannwit', pct: config[`surge_night_${v}`] });
  }

  const isRaining = await checkRain();
  if (isRaining) {
    candidates.push({ type: 'rain', label: 'Lapli', pct: config[`surge_rain_${v}`] });
  }

  const activeRides = await getActiveRideCount();
  if (activeRides >= config.demand_threshold) {
    candidates.push({ type: 'demand', label: 'Demand wo', pct: config[`surge_demand_${v}`], active_rides: activeRides });
  }

  // Apply only the single highest surge, capped at max.
  let best = { type: null, label: null, pct: 0 };
  for (const c of candidates) {
    if ((c.pct || 0) > best.pct) best = c;
  }
  if (best.pct > config.max_surge_pct) best.pct = config.max_surge_pct;
  const multiplier = parseFloat((1 + best.pct).toFixed(2));

  return {
    multiplier,
    pct: best.pct,
    type: best.type,
    factors: candidates,
    hour,
    active_rides: activeRides,
    raining: isRaining
  };
}

async function getPricingConfig() {
  try {
    const result = await pool.query(
      `SELECT value FROM service_config WHERE key = 'pricing'`
    );
    if (result.rows.length > 0) {
      const stored = typeof result.rows[0].value === 'string'
        ? JSON.parse(result.rows[0].value) : result.rows[0].value;
      return { ...DEFAULT_CONFIG, ...stored };
    }
  } catch (err) {
    console.error('Error fetching pricing config:', err.message);
  }
  return DEFAULT_CONFIG;
}

/* Save, and RECORD every value that changed - who, when, old, new.
   Jeffery, 4 Dec: "make sure Jennifer can easily adjust rates without
   developer assistance and that all changes are recorded."
   The config row and its history rows are written in ONE transaction, so a
   change can never go live without its record, nor be recorded without
   going live. `by` is whoever the console says made it ('admin' for the
   old admin page). */
async function savePricingConfig(config, by, source) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT value FROM service_config WHERE key = 'pricing' FOR UPDATE`);
    const storedRaw = cur.rows.length ? cur.rows[0].value : null;
    const stored = storedRaw ? (typeof storedRaw === 'string' ? JSON.parse(storedRaw) : storedRaw) : {};
    const before = { ...DEFAULT_CONFIG, ...stored };
    const merged = { ...DEFAULT_CONFIG, ...config };
    await client.query(
      `INSERT INTO service_config (key, value, updated_at)
       VALUES ('pricing', $1, NOW())
       ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
      [JSON.stringify(merged)]
    );
    for (const key of Object.keys(merged)) {
      if (Number(before[key]) === Number(merged[key])) continue;
      await client.query(
        `INSERT INTO pricing_changes (field, old_value, new_value, changed_by, source)
         VALUES ($1, $2, $3, $4, $5)`,
        [key, before[key] == null ? null : String(before[key]), String(merged[key]),
         String(by || 'unknown').slice(0, 80), String(source || 'admin').slice(0, 30)]);
    }
    await client.query('COMMIT');
    return merged;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally {
    client.release();
  }
}

/* One-time settings Jeffery asked for, each applied ONCE (its marker row in service_config is inserted first, so two
   instances can't both apply it) and logged in pricing_changes like a console change. After that the console owns them. */
const LAUNCH_STEPS = [
  { key: 'launch_2026_12_13', by: 'Jeffery (OK DEPLOY 13 Dec)', changes: { minimum_fare_car: 500, category_blende_public: 1 } },
  { key: 'launch_2026_12_13b', by: 'Jeffery (13 Dec: Premium 1500, Blende 5000)', changes: { minimum_fare_premium: 1500, minimum_fare_blende: 5000 } },
  /* 19 Dec: 45 real rides measured - real roads = 1.58x the straight line (median), the app counted 1.30x */
  { key: 'launch_2026_12_19_road', by: 'Jeffery (19 Dec: YES 1.55 road factor)', changes: { road_factor: 1.55 } }
];
async function applyLaunchSettings() {
  let n = 0;
  for (const st of LAUNCH_STEPS) {
    try {
      const m = await pool.query(`INSERT INTO service_config (key, value, updated_at) VALUES ($1, '"applied"', NOW())
                                  ON CONFLICT (key) DO NOTHING RETURNING key`, [st.key]);
      if (!m.rows.length) continue;
      const cur = await getPricingConfig();
      await savePricingConfig({ ...cur, ...st.changes }, st.by, 'launch');
      console.log('[PRICING] launch step ' + st.key + ' applied: ' + JSON.stringify(st.changes)); n++;
    } catch (e) { console.error('[PRICING] launch step ' + st.key + ' failed:', e.message); }
  }
  return n;
}

async function pricingHistory(limit) {
  const r = await pool.query(
    `SELECT id, field, old_value, new_value, changed_by, source, changed_at
       FROM pricing_changes ORDER BY changed_at DESC, id DESC LIMIT $1`,
    [Math.min(Math.max(Number(limit) || 100, 1), 500)]);
  return r.rows;
}

function haversineDistance(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function estimateDuration(distanceKm) {
  const avgSpeedKmh = 25;
  return Math.round((distanceKm / avgSpeedKmh) * 60);
}

/* Fare = (base + distance×per_km) × surge, floored at the vehicle minimum,
   then × (1 + ride_fare_adjust_pct), then × (1 + A/C) for a car with A/C.
   ⚠️ The ORDER of these steps is copied exactly by the booking page
   (index.html updateFare). Both must round the same number the same way,
   or the server refuses a fare the passenger was shown. Change one, change
   the other. */
const FARE_CATS = ['moto', 'car', 'premium', 'blende'];
function fareCat(rideType) { return FARE_CATS.includes(rideType) ? rideType : (rideType === 'car' ? 'car' : 'moto'); }
function rawFare(rideType, distanceKm, config, surgeMultiplier, ac) {
  const v = fareCat(rideType);
  const base = Number(config[`base_fare_${v}`]);
  const perKm = Number(config[`price_per_km_${v}`]);
  const min = Number(config[`minimum_fare_${v}`]);
  const surge = surgeMultiplier || 1.0;

  let price = base + distanceKm * perKm;
  price = price * surge;
  if (price < min) price = min;
  const adj = (v === 'moto' || v === 'car') ? (Number(config.ride_fare_adjust_pct) || 0) : 0;
  if (adj) price = price * (1 + adj);
  if (ac && v !== 'moto') price = price * (1 + (Number(config.ac_surcharge) || 0));
  return price;
}
function calculatePrice(rideType, distanceKm, config, surgeMultiplier, ac) {
  return Math.round(rawFare(rideType, distanceKm, config, surgeMultiplier, ac));
}

/* The distance exactly as the booking page measures it: straight line ×
   road factor, one decimal, never under 0.5 km. Same expression as the page's
   haversineKm (sin×sin, not **), so the two agree to the last digit. */
function pageDistanceKm(aLat, aLng, bLat, bLng, config) {
  const R = 6371, dLat = (bLat - aLat) * Math.PI / 180, dLng = (bLng - aLng) * Math.PI / 180;
  const s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(aLat * Math.PI / 180) * Math.cos(bLat * Math.PI / 180) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const km = R * 2 * Math.atan2(Math.sqrt(s), Math.sqrt(1 - s)) * (Number(config.road_factor) || 1.3);
  return Math.max(0.5, parseFloat(km.toFixed(1)));
}

/* THE WHOLE RIDE FARE, the way the passenger is charged for it:
     fare (above, rounded) + extras + extra passengers, × 2 for a round trip.
   DASH is NOT in here - it is added on top by the caller, unchanged.
   opts: { rideType, km, surge, ac, extras: {extra_stop, luggage}, extraPax, trip } */
function computeRideFare(config, opts) {
  const o = opts || {};
  const cat = fareCat(o.rideType);
  const v = cat === 'moto' ? 'moto' : 'car';          // extras + extra passengers: a Premium is a car
  const fare = calculatePrice(cat, Number(o.km) || 0, config, o.surge || 1.0, !!o.ac);
  let extras = 0;
  const ex = o.extras || {};
  if (v === 'car' && ex.extra_stop) extras += Number(config.extra_stop_fee_car) || 0;
  if (v === 'car' && ex.luggage) extras += Number(config.luggage_fee_car) || 0;
  const pax = Math.max(0, Math.floor(Number(o.extraPax) || 0));
  const paxFee = v === 'car' ? Number(config.extra_passenger_fee_car) || 0 : Number(config.extra_passenger_fee_moto) || 0;
  extras += pax * paxFee;
  const trip = o.trip === 2 ? 2 : 1;
  return { fare, extras, trip, ride_fare: (fare + extras) * trip };
}

// MsouWout commission (20%) / driver gross (80%) of the fare.
function calculateCommission(price, config) {
  const rate = (config && config.commission_rate) || DEFAULT_CONFIG.commission_rate;
  const platformFee = Math.round(price * rate);
  const driverEarning = price - platformFee;
  return { platform_fee: platformFee, driver_earning: driverEarning, commission_rate: rate };
}

/* DASH Protection — a flat 25 HTG pot per completed ride, split 80% to the
   DASH fund (20) and 20% to MsouWout (5). No percentage of the fare.
 *
 * 🚨 THE HALVES ARE 13 AND 12, NOT 12.50 AND 12.50. Jeffery, 7 Oct 2026:
 * "the passenger's receipt actually shows and charges 13 HTG, not 12.50...
 * where does the extra 0.50 HTG go?"
 *
 * He is right that it is 13, and the answer is that the other half is 12. HTG
 * has no half-gourde in practice - every amount this platform charges, stores
 * and settles is a whole number - so a 25 pot cannot be halved evenly and one
 * side has to carry the odd gourde.
 *
 * Until today that happened by ACCIDENT, in two different places, and the two
 * accidents happened to cancel out:
 *   routes/rides.js   Math.round(price + 12.5)            rounds UP   → rider pays 13
 *   services/earnings Math.round(driverGross - 12.5)      rounds UP   → driver pays 12
 * 13 + 12 = 25, so the pot was always right and nothing was ever missing. But
 * it was true by coincidence: anything that made driverGross non-integer, or
 * any change of rounding, would have silently broken the reconciliation with
 * the partner, and the declared shares (12.50/12.50) did not match the real
 * ones (13/12) so nobody could check it.
 *
 * Now it is stated instead of stumbled into. The pot is still the sum of the
 * two configured halves, the rider's half is rounded to a whole gourde, and
 * the driver's half is WHATEVER IS LEFT. Those two always add to the pot, for
 * any configuration, by construction rather than by luck.
 *
 * ⛔ This changes NO amount: 13, 12, 25, 20 and 5 are exactly what the live
 * system has been charging. Proved against the six real paid rides. */
function calculateMedicalFee(price, config) {
  const cfg = config || DEFAULT_CONFIG;
  const pot = Math.round(cfg.dash_fee_rider + cfg.dash_fee_driver);   // 25
  const riderShare = Math.round(cfg.dash_fee_rider);                  // 13
  const driverShare = pot - riderShare;                               // 12 — the remainder
  const msouwoutFee = Math.round(pot * cfg.dash_msouwout_share);      // 5
  const dashFee = pot - msouwoutFee;                                  // 20

  return {
    medical_fee: pot,                 // 25 — full DASH pot
    dash_fee: dashFee,                // 20 — to DASH medical fund
    msouwout_medical_fee: msouwoutFee,// 5  — MsouWout cut of DASH
    rider_share: riderShare,          // 13 — added to the rider's total
    driver_share: driverShare         // 12 — deducted from the driver
  };
}

async function calculateRide(pickupLat, pickupLng, dropoffLat, dropoffLng, rideType) {
  const config = await getPricingConfig();
  const surge = await getDynamicSurge(config, rideType);

  const straight = haversineDistance(pickupLat, pickupLng, dropoffLat, dropoffLng);
  const distanceKm = parseFloat((straight * config.road_factor).toFixed(1));
  const durationMin = estimateDuration(distanceKm);
  const price = calculatePrice(rideType, distanceKm, config, surge.multiplier);
  const basePrice = calculatePrice(rideType, distanceKm, config, 1.0);
  const commission = calculateCommission(price, config);
  const v = rideType === 'car' ? 'car' : 'moto';

  return {
    distance_km: distanceKm,
    duration_min: durationMin,
    ride_type: rideType,
    price,
    base_price: basePrice,
    breakdown: {
      base_fare: config[`base_fare_${v}`],
      distance_charge: Math.round(distanceKm * config[`price_per_km_${v}`]),
      minimum_fare: config[`minimum_fare_${v}`],
      surge_multiplier: surge.multiplier,
      surge_type: surge.type,
      surge_factors: surge.factors
    },
    commission,
    currency: 'HTG'
  };
}

/* What one extra passenger is worth to each party.
   Derived from the fee and the EXISTING commission rate rather than written
   out as three literals, so it cannot silently stop adding up to 50 if either
   number is ever changed. */
function calculateExtraPassenger(config, vehicleType) {
  const cfg = config || DEFAULT_CONFIG;
  const car = String(vehicleType || 'moto').toLowerCase() === 'car';
  const fee = Math.round(car ? cfg.extra_passenger_fee_car : cfg.extra_passenger_fee_moto);
  const max = car ? cfg.extra_passenger_max_car : cfg.extra_passenger_max_moto;

  /* ⛔ No fee means the option does not exist for this vehicle. Returning
     configured:false rather than a zero split, so a caller cannot quietly
     register somebody for nothing and leave DASH owed 13 the driver has to
     find. */
  if (!(fee > 0)) {
    return { configured: false, fee: 0, dash_fee: 0, msouwout_fee: 0,
             driver_fee: 0, max: max, vehicle: car ? 'car' : 'moto' };
  }
  const msouwout = Math.round(fee * cfg.commission_rate);       // the ordinary commission
  const dash = Math.round(cfg.extra_passenger_dash);            // 13, both vehicles
  const driver = fee - msouwout - dash;                         // the remainder
  return { configured: true, fee, dash_fee: dash, msouwout_fee: msouwout,
           driver_fee: driver, max: max, vehicle: car ? 'car' : 'moto' };
}

module.exports = { applyLaunchSettings,
  calculateExtraPassenger,
  getPricingConfig,
  savePricingConfig,
  pricingHistory,
  validateChanges,
  LIMITS,
  rawFare,
  pageDistanceKm,
  computeRideFare,
  calculatePrice,
  calculateCommission,
  calculateMedicalFee,
  calculateRide,
  getDynamicSurge,
  haversineDistance,
  estimateDuration,
  DEFAULT_CONFIG
};
