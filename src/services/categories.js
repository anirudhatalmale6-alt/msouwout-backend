/* ═══ VEHICLE CATEGORIES (restored 4-5 Dec 2026) ══════════════════════════
   Jeffery, 4 Dec: "The selected category must be transmitted to the server,
   validated, and used to calculate the correct fare. Drivers must be
   assigned approved vehicle categories, and the server must prevent drivers
   from accepting bookings outside their approved category. No customer
   selecting Premium or Blindé should ever be assigned an ordinary vehicle."

   The four categories are the April 2026 MyPlopPlop ones (commit 703abd6):
   Moto · Machin · Premium (SUV, from 500) · Blende (armoured, from 1500, VIP).
   Livrezon stays its own module.

   A RIDE keeps ride_type 'moto' | 'car' (everything that splits money, DASH
   and extra passengers branches on that, and must keep working) and gains
   ride_category: 'moto' | 'car' | 'premium' | 'blende'. Premium and Blende are
   cars for every purpose except WHO may drive them and what they cost.

   A DRIVER's approved categories are set by an administrator only
   (drivers.vehicle_categories). Until one is set, a driver is approved for
   what his registered vehicle is: a moto for Moto, a car for Machin - never
   Premium or Blende, which always need an explicit decision. */
const CATEGORIES = ['moto', 'car', 'premium', 'blende'];
const CAR_CLASS = ['car', 'premium', 'blende'];
const LABELS = { moto: 'Moto', car: 'Machin', premium: 'Premium', blende: 'Blende' };

const MOTO_WORDS = ['moto', 'motorcycle', 'motocyclette', 'mototaxi', 'motto', 'motor'];
const CAR_WORDS = ['car', 'machin', 'voiture', 'auto', 'automobile', 'suv'];

/* What a booking asked for. Anything not recognised is REFUSED by the caller
   (null) - it no longer quietly becomes a moto. */
function parseRideCategory(v) {
  const x = String(v == null ? '' : v).trim().toLowerCase();
  if (!x) return null;
  if (MOTO_WORDS.includes(x)) return 'moto';
  if (['car', 'machin', 'voiture', 'auto', 'automobile', 'standard'].includes(x)) return 'car';
  if (['premium', 'suv', 'prestige'].includes(x)) return 'premium';
  if (['blende', 'blinde', 'blindé', 'blendé', 'armored', 'armoured', 'bulletproof'].includes(x)) return 'blende';
  return null;
}
function vehicleClass(cat) { return CAR_CLASS.includes(cat) ? 'car' : 'moto'; }

/* A driver's approved categories, from his row. */
function driverCategories(d) {
  if (!d) return [];
  const set = Array.isArray(d.vehicle_categories) ? d.vehicle_categories.filter(c => CATEGORIES.includes(c)) : [];
  if (set.length) return set;
  const vt = String(d.vehicle_type || '').trim().toLowerCase();
  if (MOTO_WORDS.includes(vt)) return ['moto'];
  if (CAR_WORDS.includes(vt)) return ['car'];
  /* An unrecognised vehicle type keeps what it could do before categories
     existed (an ordinary moto or car ride) - never Premium or Blende. */
  return ['moto', 'car'];
}
function rideCategory(r) {
  if (!r) return 'moto';
  if (CATEGORIES.includes(r.ride_category)) return r.ride_category;
  return r.ride_type === 'car' ? 'car' : 'moto';
}
function mayDrive(driverRow, rideRow) { return driverCategories(driverRow).includes(rideCategory(rideRow)); }

/* The same rule in SQL, for the board and for push alerts. `d` = drivers alias. */
function driverCatsSql(d) {
  return `COALESCE(NULLIF(${d}.vehicle_categories, '{}'::text[]),
    CASE WHEN lower(trim(COALESCE(${d}.vehicle_type,''))) IN (${MOTO_WORDS.map(w => `'${w}'`).join(',')}) THEN ARRAY['moto']::text[]
         WHEN lower(trim(COALESCE(${d}.vehicle_type,''))) IN (${CAR_WORDS.map(w => `'${w}'`).join(',')}) THEN ARRAY['car']::text[]
         ELSE ARRAY['moto','car']::text[] END)`;
}
function rideCatSql(r) {
  return `COALESCE(${r}.ride_category, CASE WHEN ${r}.ride_type = 'car' THEN 'car' ELSE 'moto' END)`;
}

module.exports = { CATEGORIES, CAR_CLASS, LABELS, parseRideCategory, vehicleClass, driverCategories, rideCategory, mayDrive, driverCatsSql, rideCatSql };
